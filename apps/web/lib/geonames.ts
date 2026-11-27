// Parsing the GeoNames files (cities1000.txt, admin1CodesASCII.txt, countryInfo.txt). No `@/` imports: scripts/geonames.ts uses it.
export type GeoRow = { id: number; name: string; admin1: string | null; country: string; cc: string; lat: number; lng: number; population: number }

const lines = (text: string) => text.split("\n").filter((l) => l && !l.startsWith("#"))

// admin1CodesASCII.txt: "IN.36<TAB>Tamil Nadu<TAB>Tamil Nadu<TAB>1234" -> "IN.36" => "Tamil Nadu"
export const parseAdmin1 = (text: string) =>
  new Map(lines(text).flatMap((l): [string, string][] => { const f = l.split("\t"); return f[0] && f[1] ? [[f[0], f[1]]] : [] }))

// countryInfo.txt: ISO is column 0, the country's name column 4.
export const parseCountries = (text: string) =>
  new Map(lines(text).flatMap((l): [string, string][] => { const f = l.split("\t"); return f[0] && f[4] ? [[f[0], f[4]]] : [] }))

// One cities1000.txt line: id, name, ascii, alternates, lat, lng, class, code, country, cc2, admin1 code, ..., population (14).
export function parseCity(line: string, admin1: Map<string, string>, countries: Map<string, string>): GeoRow | null {
  const f = line.split("\t")
  const id = Number(f[0])
  const lat = Number(f[4])
  const lng = Number(f[5])
  if (!Number.isInteger(id) || !f[1] || !f[8] || !Number.isFinite(lat) || !Number.isFinite(lng)) return null
  return {
    id,
    name: f[1],
    admin1: admin1.get(`${f[8]}.${f[10]}`) ?? null,
    country: countries.get(f[8]) ?? f[8],
    cc: f[8],
    lat,
    lng,
    population: Number(f[14]) || 0,
  }
}

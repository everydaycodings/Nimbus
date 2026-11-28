// Live Photos, Motion Photos and stacks: the rules the worker (scripts/live.ts) applies, as plain functions.

// A still a Live Photo can belong to, its video, and the longest a Live clip runs.
export const LIVE_STILL = /\.(heic|heif|jpe?g|dng)$/i
export const LIVE_VIDEO = /\.(mov|mp4)$/i
export const LIVE_MAX_MS = 4000

export const stem = (name: string) => name.replace(/\.[^.]+$/, "").toLowerCase()

// ---- Live Photos: a still and its short video ----

export type Cand = {
  id: string
  owner: string
  parent: string | null
  name: string
  // Apple ContentIdentifier, '' or null when there is none.
  contentId?: string | null
  durationMs?: number | null
}

// The video belongs to the still: same folder, and the same ContentIdentifier, or the same name and a clip of 4 s or less.
export function liveMatch(video: Cand, still: Cand) {
  if (!LIVE_VIDEO.test(video.name) || !LIVE_STILL.test(still.name)) return false
  if (video.owner !== still.owner || video.parent !== still.parent || video.id === still.id) return false
  if (video.contentId && video.contentId === still.contentId) return true
  return (video.durationMs ?? Infinity) <= LIVE_MAX_MS && stem(video.name) === stem(still.name)
}

// video id -> still id: each video gets one still (a matching ContentIdentifier beats a matching name), each still one video.
export function pickPairs(videos: Cand[], stills: Cand[]) {
  const out = new Map<string, string>()
  const taken = new Set<string>()
  const byId = (v: Cand, s: Cand) => Boolean(v.contentId) && v.contentId === s.contentId
  for (const byContent of [true, false])
    for (const v of videos) {
      if (out.has(v.id)) continue
      const s = stills.find((x) => !taken.has(x.id) && liveMatch(v, x) && byId(v, x) === byContent)
      if (s) (out.set(v.id, s.id), taken.add(s.id))
    }
  return out
}

// ---- Motion Photos: a clip inside the JPEG (Pixel, Samsung) ----

type Tags = Record<string, unknown>
const list = (v: unknown) => (Array.isArray(v) ? v : v === undefined ? [] : [v])
const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : null)

// exiftool -j -n says this still carries a clip.
export const isMotion = (t: Tags) =>
  Number(t.MotionPhoto) === 1 ||
  Number(t.MicroVideo) === 1 ||
  t.MotionPhotoVideo !== undefined ||
  t.EmbeddedVideoFile !== undefined

// Pixel and Samsung name their motion stills; used when the head of the file didn't show the XMP.
export const motionName = (name: string) => /^MVIMG_.*\.jpe?g$/i.test(name) || /^PXL_.*\.MP(\.[^.]+)?\.jpe?g$/i.test(name)

// How many bytes at the end of the file are the clip: Pixel v1's MicroVideoOffset, or the length of the
// "MotionPhoto" item in the container directory of v2.
export function motionTail(t: Tags) {
  const off = num(t.MicroVideoOffset)
  if (off && off > 0) return off
  const sem = list(t.DirectoryItemSemantic)
  const i = sem.findIndex((s) => s === "MotionPhoto")
  const len = i >= 0 ? num(list(t.DirectoryItemLength)[i]) : null
  return len && len > 0 ? len : null
}

// An MP4 or MOV starts with a box whose type is ftyp.
export const isMp4 = (b: Uint8Array) => b.length > 12 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70

// ---- Stacks ----

// "…_BURST20201123164411530_COVER.jpg" (Pixel) names its burst and which shot is the cover.
export function burstFromName(name: string) {
  const m = /BURST(\d{8,})/i.exec(name)
  return m ? { id: m[1], cover: /_COVER/i.test(name) } : null
}

export type StackRow = {
  id: string
  owner: string
  parent: string | null
  name: string
  takenMs: number
  burstId?: string | null
  burstCover?: boolean
}
export type StackGroup = { kind: "raw" | "burst" | "similar"; ids: string[]; cover: string }

export const SIMILAR_MS = 3000
const RAW = /\.(3fr|ari|arw|cr2|cr3|crw|dcr|dng|erf|fff|iiq|k25|kdc|mef|mos|mrw|nef|nrw|orf|pef|raf|raw|rw2|rwl|sr2|srf|srw|x3f)$/i
// The cover of a stack made by hand: the first taken, JPEG/HEIC over RAW.
export const coverOf = (rows: Pick<StackRow, "id" | "name" | "takenMs">[]) => {
  const by = [...rows].sort((a, b) => a.takenMs - b.takenMs || (a.id < b.id ? -1 : 1))
  return (by.find((r) => !RAW.test(r.name)) ?? by[0]).id
}
const key = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`)

// Photos in one folder taken within 3 s of each other (neighbours in time): the pairs worth comparing with CLIP.
export function closePairs(rows: StackRow[]) {
  const sorted = [...rows].sort((a, b) => a.takenMs - b.takenMs || (a.id < b.id ? -1 : 1))
  const out: [string, string][] = []
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i]
    const b = sorted[i + 1]
    if (b.takenMs - a.takenMs <= SIMILAR_MS && a.owner === b.owner && a.parent === b.parent) out.push([a.id, b.id])
  }
  return out
}
export const pairKey = key

// Groups of 2+: RAW with its JPEG/HEIC (same folder and name), then burst members, then look-alikes (`similar`: pair keys
// CLIP found close, among closePairs). A photo is in one group. Cover: the JPEG over the RAW; a burst's own primary (the
// _COVER shot), else the first taken.
export function groupStacks(rows: StackRow[], similar: Set<string> = new Set()): StackGroup[] {
  const out: StackGroup[] = []
  const used = new Set<string>()
  const first = (g: StackRow[]) => [...g].sort((a, b) => a.takenMs - b.takenMs || (a.id < b.id ? -1 : 1))
  const add = (kind: StackGroup["kind"], g: StackRow[], cover?: StackRow) => {
    if (g.length < 2) return
    const sorted = first(g)
    out.push({ kind, ids: sorted.map((r) => r.id), cover: (cover ?? sorted[0]).id })
    g.forEach((r) => used.add(r.id))
  }
  const by = (pick: (r: StackRow) => string | null) => {
    const m = new Map<string, StackRow[]>()
    for (const r of rows) {
      const k = used.has(r.id) ? null : pick(r)
      if (k) m.set(k, [...(m.get(k) ?? []), r])
    }
    return [...m.values()]
  }
  for (const g of by((r) => `${r.owner}/${r.parent}/${stem(r.name)}`)) {
    const shots = g.filter((r) => !RAW.test(r.name))
    if (shots.length && shots.length < g.length) add("raw", g, first(shots)[0])
  }
  for (const g of by((r) => (r.burstId ? `${r.owner}/${r.burstId}` : null))) add("burst", g, g.find((r) => r.burstCover))
  // Look-alikes: chains of neighbours CLIP found close.
  const rest = rows.filter((r) => !used.has(r.id))
  let run: StackRow[] = []
  const flush = () => (add("similar", run), (run = []))
  const sorted = first(rest)
  for (let i = 0; i < sorted.length; i++) {
    const a = sorted[i]
    if (run.length && !(similar.has(key(run[run.length - 1].id, a.id)) && a.takenMs - run[run.length - 1].takenMs <= SIMILAR_MS && a.parent === run[0].parent && a.owner === run[0].owner))
      flush()
    run.push(a)
  }
  flush()
  return out
}

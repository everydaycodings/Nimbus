// One long-lived `exiftool -stay_open` child (starting Perl per file is slow), asked one request at a time.
// No `@/` imports: the worker (scripts/derive.ts) and the app (lib/image-preview.ts) both use it. Needs exiftool in the image.
import { spawn, type ChildProcess } from "node:child_process"

import { parseOffset } from "@nimbus/shared/photo-meta"

import { nice } from "./nice.ts"

const READY = Buffer.from("{ready}\n")

// What exiftool printed before its "{ready}" line, or null while the answer is still coming.
export const answer = (out: Buffer) => (out.subarray(-READY.length).equals(READY) ? out.subarray(0, -READY.length) : null)

// Collects stdout chunks; per chunk only a short rolling tail is checked for "{ready}\n" (no O(n²) concat).
export function collector() {
  const chunks: Buffer[] = []
  let tail = Buffer.alloc(0)
  return (c: Buffer) => {
    chunks.push(c)
    tail = Buffer.concat([tail, c]).subarray(-READY.length)
    return tail.equals(READY) ? answer(Buffer.concat(chunks)) : null
  }
}

let child: ChildProcess | null = null
let queue: Promise<unknown> = Promise.resolve()

function start() {
  const p = spawn(...nice("exiftool", ["-stay_open", "True", "-@", "-"]), { stdio: ["pipe", "pipe", "ignore"] })
  // Without these a missing binary or a write to a dead pipe (EPIPE) crashes the process.
  p.on("error", () => {})
  p.stdin!.on("error", () => {})
  // A dead child is never reused: the next request starts a fresh one.
  p.on("exit", () => {
    if (child === p) child = null
  })
  return p
}

function ask(args: string[]) {
  return new Promise<Buffer>((resolve, reject) => {
    const p = (child ??= start())
    const push = collector()
    const done = (e?: Error, r?: Buffer) => {
      clearTimeout(timer)
      p.stdout!.off("data", onData)
      p.off("exit", onExit)
      p.off("error", onExit)
      e ? reject(e) : resolve(r!)
    }
    const onData = (c: Buffer) => {
      const a = push(c)
      if (a) done(undefined, a)
    }
    // Died (or never started): the next request starts a fresh one.
    const onExit = () => {
      if (child === p) child = null
      done(new Error("exiftool stopped."))
    }
    const timer = setTimeout(() => {
      p.kill("SIGKILL")
      onExit()
    }, 60_000)
    p.stdout!.on("data", onData)
    p.once("exit", onExit)
    p.once("error", onExit)
    p.stdin!.write([...args, "-execute", ""].join("\n"))
  })
}

// Serialized: -stay_open answers in order, one request at a time.
export const exiftool = (args: string[]) => {
  const r = queue.then(() => ask(args))
  queue = r.catch(() => {})
  return r
}

export const isJpeg = (b: Buffer | null): b is Buffer => !!b && b.length > 2 && b[0] === 0xff && b[1] === 0xd8

// The biggest JPEG a RAW file carries: JpgFromRaw (full size, so we stop there) or the larger preview, else null.
export async function rawJpeg(file: string) {
  let best: Buffer | null = null
  for (const tag of ["JpgFromRaw", "PreviewImage", "OtherImage"]) {
    const b = await exiftool(["-b", "-m", `-${tag}`, file]).catch(() => null)
    if (!isJpeg(b)) continue
    if (tag === "JpgFromRaw") return b
    if (b.length > (best?.length ?? 0)) best = b
  }
  return best
}

// exiftool -j -n output for one file -> what the timeline stores. -n: numbers, so GPS is plain degrees.
export function parseMeta(json: string) {
  const m = (JSON.parse(json)[0] ?? {}) as Record<string, unknown>
  const d = /^(\d{4}):(\d\d):(\d\d) (\d\d):(\d\d):(\d\d)/.exec(String(m.DateTimeOriginal ?? m.CreateDate ?? ""))
  const taken = d && Number(d[1]) >= 1970 ? new Date(Date.UTC(+d[1], +d[2] - 1, +d[3], +d[4], +d[5], +d[6])) : null
  const lat = Number(m.GPSLatitude)
  const lng = Number(m.GPSLongitude)
  const gps = m.GPSLatitude !== undefined && Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null
  const w = Number(m.ImageWidth ?? m.ExifImageWidth) || null
  const h = Number(m.ImageHeight ?? m.ExifImageHeight) || null
  const turned = Number(m.Orientation) >= 5
  return { taken, offset: parseOffset(String(m.OffsetTimeOriginal ?? "")), gps, width: turned ? h : w, height: turned ? w : h }
}

export async function rawMeta(file: string) {
  const out = await exiftool(["-j", "-n", "-m", "-DateTimeOriginal", "-OffsetTimeOriginal", "-CreateDate", "-GPSLatitude", "-GPSLongitude", "-ImageWidth", "-ImageHeight", "-ExifImageWidth", "-ExifImageHeight", "-Orientation", file])
  return parseMeta(out.toString())
}

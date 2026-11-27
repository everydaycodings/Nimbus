// A viewable JPEG (or TIFF) from camera RAW bytes: the preview the camera embedded (exiftool), else libraw's dcraw_emu
// at half size. Both run niced. No `@/` imports: the worker and the app both call it.
import { execFile } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { extname, join } from "node:path"
import { promisify } from "node:util"

import { rawJpeg, rawMeta } from "./exiftool.ts"
import { nice } from "./nice.ts"

const run = promisify(execFile)

// exiftool and dcraw_emu read files, not memory, so the bytes go to a temp file for the call.
async function withRawFile<T>(bytes: Uint8Array, name: string, fn: (file: string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), "nimbus-raw-"))
  try {
    const file = join(dir, `in${extname(name)}`)
    await writeFile(file, bytes)
    return await fn(file)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export const rawPreview = (bytes: Uint8Array, name: string) =>
  withRawFile(bytes, name, async (file): Promise<Uint8Array | null> => {
    const jpg = await rawJpeg(file)
    if (jpg) return jpg
    const out = await run(...nice("dcraw_emu", ["-h", "-T", "-Z", "-", file]), { encoding: "buffer", maxBuffer: 1024 ** 3, timeout: 5 * 60_000 }).catch(() => null)
    return out?.stdout.length ? out.stdout : null
  })

// Date, GPS and size of a RAW file. A truncated head is fine (exiftool -m): see scripts/derive.ts exifMisses.
export const rawTags = (bytes: Uint8Array, name: string) => withRawFile(bytes, name, rawMeta)

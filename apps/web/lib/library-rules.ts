// Pure helpers for external libraries: the `lib:` object key, where it lives on disk, what a scan skips and
// what changed. No `@/` imports and no server-only, so the worker and node --test use them.
import { sep } from "node:path"

// A library file's s3_key: `lib:<libraryId>:<relPath>`. relPath is the path under the library's folder, "/" between
// names, the bytes exactly as on disk (no escaping: keys are only ever compared, stored, and put in a signed token or
// an S3 key for the derived thumbnail, all of which take any UTF-8).
export const LIB_PREFIX = "lib:"
const UUID_LEN = 36

export const isLibKey = (key: string) => key.startsWith(LIB_PREFIX)
export const libKey = (libraryId: string, rel: string) => `${LIB_PREFIX}${libraryId}:${rel}`

export function parseLibKey(key: string): { id: string; rel: string } | null {
  if (!isLibKey(key)) return null
  const id = key.slice(LIB_PREFIX.length, LIB_PREFIX.length + UUID_LEN)
  if (key[LIB_PREFIX.length + UUID_LEN] !== ":") return null
  const rel = key.slice(LIB_PREFIX.length + UUID_LEN + 1)
  return rel ? { id, rel } : null
}

// The relative path is names split by "/", none empty, "." or "..", or holding a NUL. A name may hold a backslash
// (it is legal on Linux).
export const safeRel = (rel: string) => rel.split("/").every((n) => n && n !== "." && n !== ".." && !n.includes("\0"))

// Longest path kept: the key, plus "thumbs/" and ".webp" and the renditions' suffixes, must stay under S3's 1024 bytes.
export const MAX_REL_BYTES = 800
export const relTooLong = (rel: string) => Buffer.byteLength(rel) > MAX_REL_BYTES

// `full` is inside `root` (both absolute, symlinks already resolved by the caller).
export const isUnder = (root: string, full: string) => full === root || full.startsWith(root.endsWith(sep) ? root : root + sep)

// Hidden files, NAS and OS housekeeping folders: never indexed.
const SKIP = /^(\.|@eaDir$|@Recycle$|#recycle$|\$RECYCLE\.BIN$|System Volume Information$|lost\+found$|Thumbs\.db$|desktop\.ini$)/i
export const skipName = (name: string) => SKIP.test(name)

// The hash from a line of `sha256sum` output. GNU sha256sum starts the line with a backslash when the file's name
// holds a backslash or a newline.
export const sha256sumHash = (out: string) => out.replace(/^\\/, "").slice(0, 64)

export const BATCH = 500
export const chunk = <T>(list: T[], n = BATCH): T[][] => {
  const out: T[][] = []
  for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n))
  return out
}

export type Seen = { size: number; mtime: number }
// What a scan found for one file against the row it has: "new" (no row), "changed" (size or mtime differ), "same".
export const compare = (had: Seen | undefined, now: Seen): "new" | "changed" | "same" =>
  !had ? "new" : had.size !== now.size || had.mtime !== now.mtime ? "changed" : "same"

// Admin's "Add library" list and "Delete library" refuse anything that isn't a plain folder name.
export const safeDir = (dir: string) => dir !== "" && dir !== "." && dir !== ".." && !/[/\\\0]/.test(dir)

// An HTTP Range header (one range) against a file of `size` bytes: the bytes to send, `partial` when a range was asked
// for, or null when it can't be met. No header, or one that isn't a single byte range, means the whole file.
export function byteRange(range: string | undefined, size: number): { start: number; end: number; partial: boolean } | null {
  const m = range ? /^bytes=(\d*)-(\d*)$/.exec(range) : null
  if (!m || (!m[1] && !m[2])) return { start: 0, end: size - 1, partial: false }
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]))
  const end = m[1] && m[2] ? Math.min(size - 1, Number(m[2])) : size - 1
  return start >= size || start > end ? null : { start, end, partial: true }
}

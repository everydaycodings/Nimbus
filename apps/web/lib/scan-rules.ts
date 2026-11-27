// Pure virus-scan rules: clamd's INSTREAM framing and replies, and who may be served what.
// No `@/` imports and no server-only, so the worker, the app and scan-rules.test.ts (node --test) share it.
import type { ScanState } from "@nimbus/shared/scan"

export type Verdict = { state: Extract<ScanState, "clean" | "infected" | "unscannable" | "too_big">; virus?: string }

// A chunk as INSTREAM wants it: a 4-byte big-endian length, then the bytes.
export function frame(chunk: Uint8Array) {
  const out = Buffer.alloc(4 + chunk.byteLength)
  out.writeUInt32BE(chunk.byteLength, 0)
  out.set(chunk, 4)
  return out
}
// A zero-length chunk ends the stream.
export const END = Buffer.alloc(4)

// clamd's reply to INSTREAM ("z" commands end it with a NUL). Anything it can't scan raises, so the job retries.
export function parseReply(raw: string): Verdict {
  const text = raw.replace(/\0+$/, "").trim()
  if (/size limit exceeded/i.test(text)) return { state: "too_big" }
  if (/^stream: OK$/.test(text)) return { state: "clean" }
  const found = text.match(/^stream: (.+) FOUND$/)
  if (found) {
    const virus = found[1]
    // AlertEncrypted: a password-protected archive can't be looked into.
    if (/^Heuristics\.Encrypted\./.test(virus)) return { state: "unscannable", virus }
    if (/^Heuristics\.Limits\.Exceeded/.test(virus)) return { state: "too_big", virus }
    return { state: "infected", virus }
  }
  throw new Error(`clamd: ${text || "no answer"}`)
}

// Over the admin's limit a file isn't read at all.
export const tooBig = (size: number, max: number) => size > max

const DAY = 86_400_000
// A scanned file is checked again after a week while it's under a month old (newer signatures).
// A clean file with a virus name was released by an admin ("Not a virus"): it stays clean.
export function needsScan(
  v: { state: ScanState | null; virus?: string | null; scannedAt: Date | null; createdAt: Date },
  now = Date.now()
) {
  if (v.state === null) return true
  if (v.state !== "clean" || v.virus || !v.scannedAt) return false
  return now - v.scannedAt.getTime() > 7 * DAY && now - v.createdAt.getTime() < 30 * DAY
}

// Why a public link, album or transfer may not serve a file, or null when it may. Infected
// files are locked even after scanning is turned off; with scanning on, only "clean" is served.
export function publicBlock(state: ScanState | null | undefined, avEnabled: boolean): string | null {
  if (state === "infected") return "This file was blocked: it contains a virus."
  if (!avEnabled || state === "clean") return null
  if (!state) return "Still checking this file for viruses, try again in a moment."
  return "This file couldn't be checked for viruses, so it can't be shared by link."
}

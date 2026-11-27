// Hardware video encoding (Admin → System → Hardware acceleration), for the worker: the setting, the
// one-time software retry, the last error, and the Test button's 1-second encode.
import { execFile } from "node:child_process"
import { promisify } from "node:util"

import { HW_MODES, videoArgs, type Hw } from "../lib/convert/rules.ts"
import { nice } from "../lib/nice.ts"
import { sql } from "./indexer.ts"

const run = promisify(execFile)

export const hwSetting = async () => {
  const [s] = await sql<{ hw: string }[]>`select hwaccel as hw from settings`
  return (HW_MODES as readonly string[]).includes(s.hw) ? (s.hw as Hw) : "off"
}

// The last lines ffmpeg said, for the admin to read.
export const stderrTail = (e: unknown) => {
  const x = e as { stderr?: unknown; message?: string }
  return String(x.stderr || x.message || "ffmpeg failed").trim().split("\n").slice(-6).join("\n").slice(-600)
}

const setError = (error: string | null) => sql`update settings set hwaccel_error = ${error} where hwaccel_error is distinct from ${error}`

// Runs `go` with the chosen hardware; if that fails, once more in software, and the reason is kept for the admin page.
// A success on hardware clears the reason. `keep`: errors that are not the hardware's fault (a cancelled job) pass through.
export async function withHw<T>(hw: Hw, go: (hw: Hw) => Promise<T>, keep: (e: unknown) => boolean = () => false): Promise<T> {
  if (hw === "off") return go("off")
  try {
    const r = await go(hw)
    await setError(null)
    return r
  } catch (e) {
    if (keep(e)) throw e
    await setError(stderrTail(e))
    return go("off")
  }
}

// One second of test video through the chosen encoder, to nowhere.
export async function hwTest(hw: Hw): Promise<{ ok: boolean; error?: string }> {
  const v = videoArgs(hw)
  const args = ["-nostdin", "-hide_banner", "-loglevel", "error", ...v.pre, "-f", "lavfi", "-i", "testsrc=duration=1:size=640x360:rate=24", "-vf", ["format=yuv420p", ...v.vf].join(","), ...v.enc, "-f", "null", "-"]
  try {
    await run(...nice("ffmpeg", args), { timeout: 30_000 })
    await setError(null)
    return { ok: true }
  } catch (e) {
    const error = stderrTail(e)
    await setError(error)
    return { ok: false, error }
  }
}

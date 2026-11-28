// Hardware video encoding (Admin → System → Hardware acceleration), for the worker: the setting, the
// one-time software retry, the last error, and the Test button's 1-second encode.
import { execFile } from "node:child_process"
import { promisify } from "node:util"

import { HW_MODES, hasEncoder, videoArgs, type Hw } from "../lib/convert/rules.ts"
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

// What this ffmpeg can encode, read once per worker.
let encoders: Promise<string> | undefined
const encoderList = () =>
  (encoders ??= run("ffmpeg", ["-hide_banner", "-encoders"]).then(
    (r) => r.stdout,
    () => ((encoders = undefined), "")
  ))

// ffmpeg killed by its timeout (execFile sets `killed`): retrying in software would double a long wait.
const timedOut = (e: unknown) => Boolean((e as { killed?: boolean })?.killed)

// Runs `go` with the chosen hardware; if that fails, once more in software. The hardware is blamed (the reason kept
// for the admin page) only when software then succeeds: when both fail, it was the input. A success on hardware clears
// the reason. `keep`: errors that are not the hardware's fault (a cancelled job) pass through, as does a timeout.
// A codec this ffmpeg has no hardware encoder for (AV1 on an older ffmpeg) goes straight to software, nothing recorded.
export async function withHw<T>(
  hw: Hw,
  go: (hw: Hw) => Promise<T>,
  keep: (e: unknown) => boolean = () => false,
  codec: "h264" | "h265" | "av1" = "h264"
): Promise<T> {
  if (hw === "off" || !hasEncoder(await encoderList(), hw, codec)) return go("off")
  try {
    const r = await go(hw)
    await setError(null)
    return r
  } catch (e) {
    if (keep(e) || timedOut(e)) throw e
    const r = await go("off")
    await setError(stderrTail(e))
    return r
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

// The file commands end to end against files-mock.mjs, for the Node client and the bash script
// (and the Go binary when NIMBUS_CLI_BIN=<path> is set). Each client runs the same scenario on its
// own fresh mock; the outputs and the resulting trees must be identical.
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { promisify } from "node:util"

import { startMock } from "./files-mock.mjs"

const run = promisify(execFile)
const CLI = new URL("../src/cli.ts", import.meta.url).pathname
const SH = new URL("../nimbus.sh", import.meta.url).pathname
const clients: Record<string, string[]> = { node: ["node", CLI], bash: ["bash", SH] }
if (process.env.NIMBUS_CLI_BIN) clients.go = [process.env.NIMBUS_CLI_BIN]

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-files-"))
  const trip = join(dir, "trip")
  mkdirSync(join(trip, "day 1"), { recursive: true })
  writeFileSync(join(trip, "a.txt"), "hello")
  writeFileSync(join(trip, "empty.txt"), "")
  writeFileSync(join(trip, "big.bin"), Buffer.alloc(9 * 1024 * 1024 + 123, 7))
  writeFileSync(join(trip, "day 1", "p.jpg"), "photo")
  writeFileSync(join(trip, "day 1", "p.MOV"), "motion")
  const pics = join(dir, "pics", "album one")
  mkdirSync(pics, { recursive: true })
  writeFileSync(join(pics, "q.jpg"), "photo two")
  writeFileSync(join(pics, "q.MOV"), "motion two")
  writeFileSync(join(pics, "q.jpg.json"), JSON.stringify({ photoTakenTime: { timestamp: "1546300800" }, geoData: { latitude: 1.5, longitude: 2.5 }, description: "hi" }))
  const when = new Date(2020, 5, 6, 12)
  for (const f of ["a.txt", "empty.txt", "big.bin"]) utimesSync(join(trip, f), when, when)
  return { dir, trip }
}

async function scenario(name: string) {
  const mock = await startMock()
  const home = mkdtempSync(join(tmpdir(), "nimbus-home-"))
  const { dir, trip } = fixture()
  const out: string[] = []
  const [bin, ...pre] = clients[name]
  const nim = async (...args: string[]) => {
    const env = { ...process.env, NIMBUS_SERVER: mock.url, NIMBUS_TOKEN: "nmu_test", NIMBUS_CONFIG_DIR: home }
    try {
      const r = await run(bin, [...pre, ...args], { env, cwd: dir, maxBuffer: 1 << 26 })
      return { code: 0, text: r.stdout }
    } catch (e: any) {
      return { code: e.code as number, text: (e.stdout as string) + (e.stderr as string) }
    }
  }
  const step = async (label: string, ...args: string[]) => {
    const r = await nim(...args)
    out.push(`## ${label} (exit ${r.code})`, ...r.text.replaceAll(dir, "<tmp>").split("\n").filter(Boolean).sort())
    return r
  }
  try {
    await step("upload", "upload", trip, "--to", "Backup/x", "-j", "3")
    out.push(mock.listing())
    await step("again", "upload", trip, "--to", "Backup/x")
    await step("ls root", "ls")
    await step("ls dir", "ls", "/Backup/x/trip/")
    await step("mkdir", "mkdir", "A/B/C")
    await step("mv into", "mv", "Backup/x/trip/a.txt", "A/B/C")
    await step("mv rename", "mv", "A/B/C/a.txt", "A/B/renamed.txt")
    await step("rm", "rm", "Backup/x/trip/empty.txt")
    await step("rm missing", "rm", "nope/nothing")
    out.push(mock.listing())
    const dl = join(dir, "dl")
    await step("download dir", "download", "Backup/x/trip", dl)
    await step("download file", "download", "Backup/x/trip/big.bin", join(dir, "big.copy"))
    out.push(`big ${readFileSync(join(dir, "big.copy")).equals(readFileSync(join(trip, "big.bin")))}`)
    out.push(`dl ${readFileSync(join(dl, "day 1", "p.jpg"), "utf8")}`)
    // Resume: a partial file is continued with a Range request.
    writeFileSync(join(dir, "part.bin.nimbus-part"), readFileSync(join(trip, "big.bin")).subarray(0, 1000))
    await step("resume", "download", "Backup/x/trip/big.bin", join(dir, "part.bin"))
    out.push(`resumed ${readFileSync(join(dir, "part.bin")).equals(readFileSync(join(trip, "big.bin")))}`)
    // A part file from another version: the SHA-256 doesn't match, so it starts over.
    writeFileSync(join(dir, "stale.bin.nimbus-part"), Buffer.alloc(1000, 1))
    await step("stale part", "download", "Backup/x/trip/big.bin", join(dir, "stale.bin"))
    out.push(`restarted ${readFileSync(join(dir, "stale.bin")).equals(readFileSync(join(trip, "big.bin")))}`)
    // sync: change one file, add one, remove one, then mirror.
    const src = join(dir, "src")
    mkdirSync(join(src, "sub"), { recursive: true })
    writeFileSync(join(src, "keep.txt"), "keep")
    writeFileSync(join(src, "sub", "new.txt"), "new")
    await step("sync first", "sync", src, "Mirror")
    writeFileSync(join(src, "keep.txt"), "changed")
    writeFileSync(join(src, "sub", "other.txt"), "other")
    await step("sync dry", "sync", src, "Mirror", "--dry-run")
    out.push(mock.listing())
    await step("sync", "sync", src, "Mirror")
    await step("sync again", "sync", src, "Mirror")
    await step("rm local then sync", "sync", src, "Mirror", "--dry-run")
    out.push(mock.listing())
    // The whole of My files only with --force.
    await step("sync root", "sync", src, "/", "--dry-run")
    // Symlinks are skipped, never followed (this one is a loop).
    symlinkSync(src, join(src, "loop"))
    symlinkSync(join(src, "keep.txt"), join(src, "link.txt"))
    await step("sync symlinks", "sync", src, "Mirror", "--dry-run")
    // A folder it can't read stops sync before anything is trashed (root reads everything: skipped).
    if (process.getuid?.() !== 0) {
      mkdirSync(join(src, "locked"))
      chmodSync(join(src, "locked"), 0)
      await step("sync unreadable", "sync", src, "Mirror")
      chmodSync(join(src, "locked"), 0o755)
    }
    out.push(mock.listing())
    // Takeout and Photos: sidecar date, month folders, live photo next to its photo, album per folder.
    await step("photos", "upload", join(dir, "pics"), "--photos", "--takeout", "--album-per-folder")
    out.push(mock.listing())
    const p = mock.node("Camera/2019/01/q.jpg") ?? mock.node("Camera/2018/12/q.jpg")
    out.push(`meta ${JSON.stringify(p?.meta)} album ${p?.album}`)
    out.push(`plan ${mock.log.filter((l: string) => l.startsWith("plan")).at(-1)}`)
  } finally {
    mock.close()
  }
  return out
}

let base: string[] | undefined
for (const name of Object.keys(clients)) {
  test(`files: ${name} runs the scenario`, { timeout: 120_000 }, async () => {
    const out = await scenario(name)
    const text = out.join("\n")
    assert.match(text, /5 uploaded, 0 skipped, 0 failed/)
    assert.match(text, /big true/)
    assert.match(text, /resumed true/)
    assert.match(text, /restarted true/)
    assert.match(text, /## sync root \(exit 2\)\n.*add --force/)
    assert.match(text, /skipped symlink <tmp>\/src\/loop/)
    if (process.getuid?.() !== 0) assert.match(text, /## sync unreadable \(exit 1\)\nnimbus: Can't read <tmp>\/src\/locked\. Nothing was changed\./)
    assert.match(text, /plan plan purpose=camera/)
    assert.match(text, /meta \{"takenAt":"2019-01-01T00:00:00.000Z","lat":1.5,"lng":2.5,"description":"hi"\} album album one/)
    if (!base) base = out
    else assert.deepEqual(out, base)
  })
}

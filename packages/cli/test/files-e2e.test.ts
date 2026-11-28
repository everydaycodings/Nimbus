// The file commands end to end against files-mock.mjs, for the Node client and the bash script
// (and the Go binary when NIMBUS_CLI_BIN=<path> is set). Each client runs the same scenario on its
// own fresh mock; the outputs and the resulting trees must be identical.
import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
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

// ---- batch 2026-11: find, trash, versions, du, quota, link, cat, stdin upload and two-way sync ----
async function scenario2(name: string) {
  const mock = await startMock()
  const home = mkdtempSync(join(tmpdir(), "nimbus-home-"))
  const dir = mkdtempSync(join(tmpdir(), "nimbus-files2-"))
  const out: string[] = []
  const [bin, ...pre] = clients[name]
  const nim = async (input: string | null, ...args: string[]) => {
    const env = { ...process.env, NIMBUS_SERVER: mock.url, NIMBUS_TOKEN: "nmu_test", NIMBUS_CONFIG_DIR: home, XDG_DATA_HOME: join(home, "data") }
    const p = run(bin, [...pre, ...args], { env, cwd: dir, maxBuffer: 1 << 26 })
    if (input !== null) p.child.stdin!.end(input)
    else p.child.stdin!.end()
    try {
      const r = await p
      return { code: 0, text: r.stdout, err: r.stderr }
    } catch (e: any) {
      return { code: e.code as number, text: (e.stdout as string) + (e.stderr as string), err: e.stderr as string }
    }
  }
  const step = async (label: string, ...args: string[]) => {
    const r = await nim(null, ...args)
    out.push(`## ${label} (exit ${r.code})`, ...r.text.replaceAll(dir, "<tmp>").replaceAll(mock.url, "<srv>").replace(/\d{4}-\d\d-\d\dT[\d:.]+Z\t/g, "<date>\t").replace(/\d{4}-\d\d-\d\dT[\d:.]+Z (ok|\d+ failed)/g, "<last> $1").split("\n").filter(Boolean).sort())
    return r
  }
  try {
    const stuff = join(dir, "stuff")
    mkdirSync(join(stuff, "sub"), { recursive: true })
    writeFileSync(join(stuff, "a.txt"), "alpha")
    writeFileSync(join(stuff, "sub", "b.txt"), "bravo")
    await step("upload", "upload", stuff, "--to", "Docs", "-j", "1")
    await step("find", "find", "a.txt")
    await step("find snippet", "find", "b.txt", "--snippet")
    await step("find none", "find", "zzz")
    await step("find usage", "find")
    await step("find bad type", "find", "x", "--type", "nope")
    await step("find no tag", "find", "x", "--tag", "nope")
    await step("cat", "cat", "Docs/stuff/a.txt")
    await step("cat folder", "cat", "Docs")
    writeFileSync(join(stuff, "a.txt"), "alpha two")
    await step("sync one-way", "sync", stuff, "Docs/stuff")
    await step("versions", "versions", "Docs/stuff/a.txt")
    await step("versions folder", "versions", "Docs")
    await step("versions missing", "versions", "keep", "Docs/stuff/a.txt", "v9")
    await step("du", "du", "Docs")
    await step("du bytes", "du", "Docs/stuff", "-b")
    await step("du file", "du", "Docs/stuff/a.txt")
    await step("quota", "quota")
    // The trash: the same path trashed twice is ambiguous.
    await step("rm", "rm", "Docs/stuff/sub/b.txt")
    await step("reupload", "upload", stuff, "--to", "Docs", "-j", "1")
    await step("rm again", "rm", "Docs/stuff/sub/b.txt")
    const tl = await step("trash list", "trash")
    await step("trash restore ambiguous", "trash", "restore", "Docs/stuff/sub/b.txt")
    await step("trash restore missing", "trash", "restore", "nothing/here")
    const id = tl.text.split("\n").filter(Boolean).at(-1)!.split("\t")[0]
    await step("trash restore id", "trash", "restore", id)
    await step("trash rm no prompt", "trash", "rm", "Docs/stuff/sub/b.txt")
    await step("trash empty no prompt", "trash", "empty")
    await step("trash empty", "trash", "empty", "--yes")
    await step("trash empty again", "trash", "empty", "--yes")
    // Links.
    await step("link", "link", "Docs/stuff/a.txt", "--name", "team", "--expires", "7d", "--no-download")
    await step("link bad expires", "link", "Docs/stuff/a.txt", "--expires", "soon")
    await step("link list", "link", "list", "Docs/stuff/a.txt")
    await step("link log", "link", "log", "00000000-0000-4000-8000-000000000099")
    out.push(`mock link ${JSON.stringify(mock.links.map((l: any) => ({ name: l.name, allowDownload: l.allowDownload, hasExpiry: !!l.expiresAt })))}`)
    await step("link revoke url", "link", "revoke", `${mock.url}/s/tok1`)
    await step("link revoke none", "link", "revoke", `${mock.url}/s/nope`)
    // stdin
    const r = await nim("from stdin", "upload", "-", "--name", "note.txt", "--to", "Docs")
    out.push(`## stdin (exit ${r.code})`, ...r.text.split("\n").filter(Boolean).sort())
    await step("stdin no name", "upload", "-")
    const r2 = await nim("from stdin", "upload", "-", "--name", "note.txt")
    out.push(`## stdin again (exit ${r2.code})`, ...r2.text.split("\n").filter(Boolean).sort())
    // Transfers.
    const tx = join(dir, "tx")
    mkdirSync(tx)
    writeFileSync(join(tx, "f.txt"), "tx")
    await step("transfer", "transfer", tx, "--link", "--to", "a@b.c,c@d.e", "--title", "Hi", "--days", "3")
    await step("transfer none", "transfer", tx)
    await step("transfer days", "transfer", tx, "--link", "--days", "99")
    await step("transfer remote", "transfer", "--remote", "Docs/stuff", "--link", "--downloads", "2")
    const tl2 = await step("transfer list", "transfer", "list")
    const tid = tl2.text.split("\n").filter(Boolean).find((l) => l.endsWith("\tHi"))!.split("\t")[0]
    await step("transfer log", "transfer", "log", tid)
    await step("transfer revoke", "transfer", "revoke", tid)
    // Two-way sync.
    const two = join(dir, "two")
    mkdirSync(join(two, "sub"), { recursive: true })
    writeFileSync(join(two, "a.txt"), "A")
    writeFileSync(join(two, "b.txt"), "B")
    writeFileSync(join(two, "sub", "c.txt"), "C")
    writeFileSync(join(two, "skip.swp"), "ignored")
    writeFileSync(join(two, ".nimbusignore"), "*.log\n")
    writeFileSync(join(two, "x.log"), "ignored")
    const tw = (label: string, ...more: string[]) => step(label, "sync", two, "Two", "--two-way", "--device", "box", ...more)
    await tw("2w dry", "--dry-run")
    out.push(`state files ${existsSync(join(home, "sync")) ? readdirSync(join(home, "sync")).length : 0}`)
    await tw("2w first")
    await tw("2w again")
    out.push(mock.listing())
    // Both sides edit a.txt: both survive. The server trashes c.txt: it comes off this computer. b.txt goes here: it is trashed there.
    writeFileSync(join(two, "a.txt"), "A-local")
    mock.node("Two/a.txt").data = Buffer.from("A-remote")
    mock.node("Two/sub/c.txt").trashed = true
    await tw("2w conflict dry", "--dry-run")
    await tw("2w conflict")
    out.push(`a.txt ${readFileSync(join(two, "a.txt"), "utf8")} | ${readFileSync(join(two, "a (conflict, box).txt"), "utf8")}`)
    const trashRoot = join(home, "data", "nimbus", "sync-trash", "two")
    out.push(`sync trash ${existsSync(trashRoot) ? readdirSync(trashRoot).map((d) => readdirSync(join(trashRoot, d, "sub")).join(",")).join(";") : "none"}`)
    out.push(`c.txt here ${existsSync(join(two, "sub", "c.txt"))}`)
    await tw("2w settled")
    require_rm(join(two, "b.txt"))
    await tw("2w delete")
    out.push(mock.listing())
    // The remote file changes and nothing here did: it comes down.
    mock.node("Two/a.txt").data = Buffer.from("A-remote-2")
    await tw("2w download")
    out.push(`a.txt ${readFileSync(join(two, "a.txt"), "utf8")}`)
    // A file here and a folder there is left alone; a half-downloaded file is fetched again; a path that would leave the folder is refused.
    writeFileSync(join(two, "m"), "file")
    await step("mkdir m", "mkdir", "Two/m")
    await tw("2w mismatch")
    out.push(`m still a file ${readFileSync(join(two, "m"), "utf8")}`)
    rmSync(join(two, "m"))
    writeFileSync(join(two, "a.txt.nimbus-part"), "cut")
    await tw("2w broken")
    const evil = await fetch(`${mock.url}/api/v1/uploads/folders`, { method: "POST", headers: { authorization: "Bearer nmu_test", "content-type": "application/json" }, body: JSON.stringify({ parentId: null, paths: ["Two/../x"] }) })
    out.push(`evil ${evil.status}`)
    await tw("2w unsafe")
    out.push(`escaped ${existsSync(join(dir, "x"))}`)
    mock.node("Two/..").trashed = true
    // Mass delete guard.
    const mass = join(dir, "mass")
    mkdirSync(mass)
    for (let i = 0; i < 12; i++) writeFileSync(join(mass, `f${String(i).padStart(2, "0")}.txt`), `file ${i}`)
    const ms = (label: string, ...more: string[]) => step(label, "sync", mass, "Mass", "--two-way", "--device", "box", ...more)
    await ms("mass first")
    for (let i = 0; i < 12; i++) require_rm(join(mass, `f${String(i).padStart(2, "0")}.txt`))
    await ms("mass guard")
    await ms("mass force", "--force")
    // A second run at the same time is refused.
    const id2 = createHash("sha256").update(`${mock.url}\ntester@example.com\n${mass}\nMass`).digest("hex")
    writeFileSync(join(home, "sync", `${id2}.lock`), String(process.pid))
    await ms("mass locked")
    // Saved pairs.
    await step("pair add", "sync", "add", two, "Two", "--two-way", "--name", "work", "--device", "box")
    await step("pair add again", "sync", "add", two, "Two", "--name", "work")
    await step("pair add one-way", "sync", "add", mass, "Mass2", "--name", "mass")
    await step("pair list", "sync", "list")
    await step("pair run", "sync", "work")
    await step("pair run all", "sync")
    await step("pair status", "sync", "status")
    await step("pair remove", "sync", "remove", "mass")
    await step("pair list after", "sync", "list")
    // A symlinked folder is not followed: what the server has under it is refused, nothing lands outside.
    const seed = join(dir, "seed"), outside = join(dir, "outside"), linked = join(dir, "linked")
    mkdirSync(join(seed, "docs"), { recursive: true })
    writeFileSync(join(seed, "docs", "report.docx"), "r")
    mkdirSync(outside)
    mkdirSync(linked)
    symlinkSync(outside, join(linked, "docs"))
    await step("link seed", "upload", seed, "--to", "Link", "-j", "1")
    await step("link sync", "sync", linked, "Link/seed", "--two-way", "--device", "box")
    out.push(`outside ${readdirSync(outside).length}`)
    await step("link sync 2", "sync", linked, "Link/seed", "--two-way", "--device", "box")
    out.push(`server docs trashed ${!!mock.node("Link/seed/docs")?.trashed}`)
    // A file this run can't read stops it before anything changes.
    const lk = join(dir, "lk")
    mkdirSync(lk)
    writeFileSync(join(lk, "no.txt"), "x")
    chmodSync(join(lk, "no.txt"), 0)
    if (process.getuid?.() !== 0) await step("hash unreadable", "sync", lk, "Lk", "--two-way", "--device", "box")
    // A conflict copy's name already taken here (by an ignored file): both files stay.
    const cf = join(dir, "cf")
    mkdirSync(cf)
    writeFileSync(join(cf, "a.txt"), "one")
    writeFileSync(join(cf, ".nimbusignore"), "*conflict*\n")
    const cfs = (label: string) => step(label, "sync", cf, "Cf", "--two-way", "--device", "box")
    await cfs("cf first")
    writeFileSync(join(cf, "a.txt"), "local")
    writeFileSync(join(cf, "a (conflict, box).txt"), "taken")
    mock.node("Cf/a.txt").data = Buffer.from("remote")
    await cfs("cf taken")
    out.push(`cf ${readFileSync(join(cf, "a.txt"), "utf8")} | ${readFileSync(join(cf, "a (conflict, box).txt"), "utf8")}`)
    // A saved pair on the whole of My files needs --force once, at add.
    const rt = join(dir, "rt")
    mkdirSync(rt)
    await step("root add", "sync", "add", rt, "/", "--two-way", "--name", "rootp")
    await step("root add force", "sync", "add", rt, "/", "--two-way", "--name", "rootp", "--force")
    out.push(`root saved ${JSON.parse(readFileSync(join(home, "sync", "pairs.json"), "utf8")).pairs.find((p: { name: string }) => p.name === "rootp").root}`)
    await step("root run", "sync", "rootp", "--dry-run")
  } finally {
    mock.close()
  }
  return out
}
function require_rm(f: string) { writeFileSync(f, ""); rmSync(f) }

for (const name of Object.keys(clients)) {
  // The bash and Go clients join this scenario once they have the same commands (NIMBUS_E2E_ALL=1).
  if (name !== "node" && !process.env.NIMBUS_E2E_ALL) continue
  test(`files batch 2: ${name} runs the scenario`, { timeout: 180_000 }, async () => {
    const out = await scenario2(name)
    const text = out.join("\n")
    assert.match(text, /## find \(exit 0\)\nf\t5\tDocs\/stuff\/a\.txt/)
    assert.match(text, /## find snippet \(exit 0\)\n\tb\.txt in name\.txt|\tb\.txt in b\.txt/)
    assert.match(text, /## find none \(exit 0\)\n## find usage \(exit 2\)/)
    assert.match(text, /## find bad type \(exit 2\)\n.*--type is one of/)
    assert.match(text, /## find no tag \(exit 1\)\nnimbus: No tag named nope\./)
    assert.match(text, /## cat \(exit 0\)\nalpha\n## cat folder \(exit 2\)\nnimbus: cat works on files\./)
    assert.match(text, /## versions \(exit 0\)\nv1\t[^\n]*\n?[^]*v2\t[^\n]*current/)
    assert.match(text, /## versions folder \(exit 2\)\nnimbus: Versions are for files\./)
    assert.match(text, /nimbus: \/Docs\/stuff\/a\.txt has no version v9\./)
    assert.match(text, /## du \(exit 0\)\n[^]*\ttotal/)
    assert.match(text, /## du file \(exit 2\)\nnimbus: du works on folders\./)
    assert.match(text, /used 12 GB of 50 GB \(24%\)/)
    assert.match(text, /versions and trash\t1\.0 GB/)
    assert.match(text, /## trash restore ambiguous \(exit 2\)\n[^]*is in the trash 2 times:/)
    assert.match(text, /## trash restore missing \(exit 1\)\nnimbus: Not in the trash: nothing\/here/)
    assert.match(text, /## trash restore id \(exit 0\)\nrestored \/Docs\/stuff\/sub\/b\.txt/)
    assert.match(text, /## trash rm no prompt \(exit 2\)\nnimbus: Add --yes to do this without a prompt\./)
    assert.match(text, /## trash empty no prompt \(exit 2\)/)
    assert.match(text, /## trash empty \(exit 0\)\nemptied the trash \(1 items\)/)
    assert.match(text, /## trash empty again \(exit 0\)\nThe trash is empty\./)
    assert.match(text, /## link \(exit 0\)\n<srv>\/s\/tok1/)
    assert.match(text, /## link bad expires \(exit 2\)\nnimbus: --expires is like 90m, 12h or 7d\./)
    assert.match(text, /\tview,password|\t<srv>\/s\/tok1\t0\t0\t<date>/.source ? /<srv>\/s\/tok1\t0\t0\t[^\t]*\tview\tteam/ : /x/)
    assert.match(text, /mock link \[\{"name":"team","allowDownload":false,"hasExpiry":true\}\]/)
    assert.match(text, /## link log [^\n]*\(exit 0\)\n<date>\tdownload\t-\ta\.txt\n<date>\tview\t1\.2\.3\.4\t/)
    assert.match(text, /## link revoke url \(exit 0\)\nrevoked 00000000/)
    assert.match(text, /## link revoke none \(exit 1\)\nnimbus: No link of yours has that address\./)
    assert.match(text, /## stdin \(exit 0\)\n1 uploaded, 0 skipped, 0 failed\nuploaded Docs\/note\.txt \(10\)/)
    assert.match(text, /## transfer \(exit 0\)\n<srv>\/t\/tl1\nadded tx\/f\.txt \(2\)/)
    assert.match(text, /## transfer none \(exit 2\)/)
    assert.match(text, /## transfer days \(exit 2\)\nnimbus: This server keeps transfers up to 30 days\./)
    assert.match(text, /## transfer remote \(exit 0\)\n<srv>\/t\/tl\d+/)
    assert.match(text, /\tactive\t1\t2\t0\t<date>\tHi/)
    assert.match(text, /## transfer log [^\n]*\(exit 0\)\n<date>\tSomeone\tdownload\t-\t/)
    assert.match(text, /## transfer revoke [^\n]*\(exit 0\)\nrevoked 00000000/)
    assert.match(text, /## stdin no name \(exit 2\)/)
    assert.match(text, /## stdin again \(exit 0\)\n0 uploaded, 1 skipped, 0 failed\nskipped note\.txt \(already uploaded\)/)
    // two-way
    assert.match(text, /## 2w dry \(exit 0\)\ndry run: 4 to upload, 0 to download, 0 to trash, 0 to remove, 0 conflicts\nwould create sub\/ \(server\)/)
    assert.match(text, /state files 0/)
    assert.match(text, /## 2w first \(exit 0\)\n[^]*4 uploaded, 0 downloaded, 0 trashed, 0 removed, 0 conflicts, 0 failed/)
    assert.doesNotMatch(text, /skip\.swp|x\.log/)
    assert.match(text, /## 2w again \(exit 0\)\n0 uploaded, 0 downloaded, 0 trashed, 0 removed, 0 conflicts, 0 failed/)
    assert.match(text, /## 2w conflict dry \(exit 0\)\n[^]*would conflict a\.txt -> a \(conflict, box\)\.txt/)
    assert.match(text, /conflict a\.txt -> a \(conflict, box\)\.txt/)
    assert.match(text, /a\.txt A-remote \| A-local/)
    assert.match(text, /removed sub\/c\.txt \(to sync trash\)/)
    assert.match(text, /sync trash c\.txt/)
    assert.match(text, /c\.txt here false/)
    assert.match(text, /## 2w settled \(exit 0\)\n0 uploaded, 0 downloaded, 0 trashed, 0 removed, 0 conflicts, 0 failed/)
    assert.match(text, /## 2w delete \(exit 0\)\n[^]*trashed b\.txt/)
    assert.match(text, /a\.txt A-remote-2/)
    assert.match(text, /## 2w mismatch \(exit 1\)\n[^]*failed m: a file on one side and a folder on the other/)
    assert.match(text, /m still a file file/)
    assert.match(text, /## 2w broken \(exit 0\)\n[^]*downloaded a\.txt \(10\)/)
    assert.match(text, /## 2w unsafe \(exit 1\)\n[^]*failed \.\.: unsafe path from the server/)
    assert.match(text, /escaped false/)
    assert.match(text, /## mass guard \(exit 1\)\n[^]*nimbus: This run would trash 12 on the server and remove 0 here \(of 12 tracked\)\. Check both folders, then run again with --force\./)
    assert.match(text, /## mass force \(exit 0\)\n[^]*0 uploaded, 0 downloaded, 12 trashed, 0 removed, 0 conflicts, 0 failed/)
    assert.match(text, /## mass locked \(exit 1\)\nnimbus: This folder is already syncing \(pid \d+\)\./)
    assert.match(text, /## pair add \(exit 0\)\nadded work: <tmp>\/two <-> \/Two \(two-way\)/)
    assert.match(text, /## pair add again \(exit 2\)\nnimbus: A pair called work exists\./)
    assert.match(text, /added mass: <tmp>\/mass -> \/Mass2 \(one-way\)/)
    assert.match(text, /work\ttwo-way\t<tmp>\/two\t\/Two\t<last> ok/)
    assert.match(text, /## pair run all \(exit 0\)\n[^]*== mass\n== work/)
    assert.match(text, /work\ttwo-way\t<tmp>\/two\t\/Two\t<last> ok/)
    assert.match(text, /service: (running|stopped|not installed)/)
    assert.match(text, /## pair remove \(exit 0\)\nremoved mass/)
    assert.match(text, /## link sync \(exit 1\)\n[^]*failed docs\/report\.docx: unsafe path: docs is a link/)
    assert.match(text, /outside 0/)
    assert.match(text, /server docs trashed false/)
    if (process.getuid?.() !== 0) assert.match(text, /## hash unreadable \(exit 1\)\nnimbus: Can't read <tmp>\/lk\/no\.txt\. Nothing was changed\./)
    assert.match(text, /## cf taken \(exit 1\)\n[^]*failed a\.txt: a \(conflict, box\)\.txt already exists/)
    assert.match(text, /cf local \| taken/)
    assert.match(text, /## root add \(exit 2\)\nnimbus: That would sync the whole of My files\. Name a folder, or add --force\./)
    assert.match(text, /## root add force \(exit 0\)/)
    assert.match(text, /root saved true/)
    assert.match(text, /## root run \(exit 0\)\n/)
    if (process.env.NIMBUS_E2E_ALL) {
      if (!base2) base2 = out
      else assert.deepEqual(out, base2)
    }
  })
}
let base2: string[] | undefined

test("sync --watch runs once, notices a change and stops on SIGTERM", { timeout: 60_000 }, async () => {
  const mock = await startMock()
  const home = mkdtempSync(join(tmpdir(), "nimbus-home-"))
  const dir = mkdtempSync(join(tmpdir(), "nimbus-watch-"))
  const w = join(dir, "w")
  mkdirSync(w)
  writeFileSync(join(w, "a.txt"), "a")
  const child = spawn("node", [CLI, "sync", w, "Watch", "--two-way", "--watch"], { env: { ...process.env, NIMBUS_SERVER: mock.url, NIMBUS_TOKEN: "nmu_test", NIMBUS_CONFIG_DIR: home, XDG_DATA_HOME: join(home, "data") }, cwd: dir })
  let text = ""
  child.stdout.on("data", (d) => (text += d))
  const until = async (re: RegExp) => {
    for (let i = 0; i < 200 && !re.test(text); i++) await new Promise((r) => setTimeout(r, 100))
    assert.match(text, re)
  }
  const exit = new Promise<number | null>((r) => child.on("exit", r))
  try {
    await until(/uploaded a\.txt \(1\)/)
    assert.match(text, /^== w \d\d:\d\d:\d\d\n/)
    writeFileSync(join(w, "b.txt"), "bb")
    await until(/uploaded b\.txt \(2\)/)
    child.kill("SIGTERM")
    assert.equal(await exit, 0)
    assert.match(mock.listing(), /file Watch\/b\.txt 2/)
  } finally {
    child.kill("SIGKILL")
    mock.close()
  }
})

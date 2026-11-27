// File commands: path mapping, Takeout sidecars, month folders, live-photo companions and the sync diff.
// The Go client has the same cases in cli-go/files_test.go.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

process.env.NIMBUS_CLI_TEST = "1"
const { cleanRemote, collect, companionOf, findSidecar, monthDir, parseTakeout, syncDiff } = await import("../src/cli.ts")

test("cleanRemote trims and refuses ..", () => {
  assert.equal(cleanRemote("/a//b/./c/"), "a/b/c")
  assert.equal(cleanRemote("/"), "")
  assert.throws(() => cleanRemote("a/../b"))
})

test("findSidecar finds Takeout's json names", () => {
  const has = (...names: string[]) => (n: string) => names.includes(n)
  assert.equal(findSidecar("IMG_1.jpg", has("IMG_1.jpg.json")), "IMG_1.jpg.json")
  assert.equal(findSidecar("IMG_1.jpg", has("IMG_1.jpg.supplemental-metadata.json")), "IMG_1.jpg.supplemental-metadata.json")
  assert.equal(findSidecar("IMG_1.jpg", has("IMG_1.jpg.supplemental-metad.json")), "IMG_1.jpg.supplemental-metad.json")
  assert.equal(findSidecar("IMG_1-edited.jpg", has("IMG_1.jpg.json")), "IMG_1.jpg.json")
  assert.equal(findSidecar("IMG_1(1).jpg", has("IMG_1.jpg(1).json")), "IMG_1.jpg(1).json")
  assert.equal(findSidecar("IMG_2.jpg", has("IMG_1.jpg.json")), null)
})

test("parseTakeout reads date, position and description", () => {
  const m = parseTakeout(JSON.stringify({ photoTakenTime: { timestamp: "1546300800" }, geoData: { latitude: 15.5, longitude: 73.8 }, description: " Beach " }))
  assert.deepEqual(m, { takenAt: "2019-01-01T00:00:00.000Z", lat: 15.5, lng: 73.8, description: "Beach" })
  // No position in geoData: geoDataExif is used; zero means none.
  assert.deepEqual(parseTakeout(JSON.stringify({ geoData: { latitude: 0, longitude: 0 }, geoDataExif: { latitude: 1, longitude: 2 } })), { lat: 1, lng: 2 })
  assert.equal(parseTakeout(JSON.stringify({ geoData: { latitude: 0, longitude: 0 } })), null)
  assert.equal(parseTakeout("not json"), null)
  assert.equal(parseTakeout(JSON.stringify({ geoData: { latitude: 200, longitude: 0 } })), null)
})

test("monthDir is Camera/YYYY/MM in local time", () => {
  assert.equal(monthDir(new Date(2024, 2, 5, 12)), "Camera/2024/03")
  assert.equal(monthDir(new Date(2019, 11, 31, 12)), "Camera/2019/12")
})

test("companionOf pairs live videos and xmp files with their photo", () => {
  const names = ["IMG_1.HEIC", "IMG_1.MOV", "IMG_1.HEIC.xmp", "IMG_2.jpg", "IMG_2.xmp", "clip.mov"]
  assert.equal(companionOf("IMG_1.MOV", names), "IMG_1.HEIC")
  assert.equal(companionOf("IMG_1.HEIC.xmp", names), "IMG_1.HEIC")
  assert.equal(companionOf("IMG_2.xmp", names), "IMG_2.jpg")
  assert.equal(companionOf("clip.mov", names), null)
  assert.equal(companionOf("IMG_1.HEIC", names), null)
})

test("collect keeps folder structure under --to, or files by month with --photos, and skips Takeout json", () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-cli-"))
  const root = join(dir, "trip")
  mkdirSync(join(root, "day1"), { recursive: true })
  writeFileSync(join(root, "a.txt"), "a")
  utimesSync(join(root, "a.txt"), new Date(2020, 5, 6, 12), new Date(2020, 5, 6, 12))
  writeFileSync(join(root, "day1", "p.jpg"), "p")
  writeFileSync(join(root, "day1", "p.MOV"), "m")
  writeFileSync(join(root, "day1", "p.jpg.json"), JSON.stringify({ photoTakenTime: { timestamp: "1546300800" }, geoData: { latitude: 1, longitude: 2 } }))
  const none = { photos: false, takeout: false, albums: false }
  const plain = collect([root, join(root, "a.txt")], "Backup/x", none).map((j) => j.remote)
  assert.deepEqual(plain, ["Backup/x/trip/a.txt", "Backup/x/trip/day1/p.MOV", "Backup/x/trip/day1/p.jpg", "Backup/x/trip/day1/p.jpg.json", "Backup/x/a.txt"])

  const t = collect([root], "", { photos: true, takeout: true, albums: true })
  const month = monthDir(new Date("2019-01-01T00:00:00.000Z"))
  assert.deepEqual(t.map((j) => j.remote), ["Camera/2020/06/a.txt", `${month}/p.MOV`, `${month}/p.jpg`])
  const photo = t.find((j) => j.remote.endsWith("p.jpg"))!
  assert.deepEqual(photo.meta, { takenAt: "2019-01-01T00:00:00.000Z", lat: 1, lng: 2 })
  assert.equal(photo.album, "day1")
})

test("syncDiff uploads new and changed files and trashes only the top of what's gone", () => {
  const e = (path: string, kind: "file" | "folder", sha256: string | null = null, size = 1) => ({ id: path, path, kind, size, sha256 })
  const local = [
    { rel: "same.txt", sha: "aa", size: 1 },
    { rel: "changed.txt", sha: "bb", size: 1 },
    { rel: "new.txt", sha: "cc", size: 1 },
    { rel: "d/keep.txt", sha: "dd", size: 1 },
    { rel: "nohash.txt", sha: "ee", size: 5 },
  ]
  const remote = [
    e("same.txt", "file", "aa"),
    e("changed.txt", "file", "zz"),
    e("d", "folder"),
    e("d/keep.txt", "file", "dd"),
    e("d/old.txt", "file", "11"),
    e("gone", "folder"),
    e("gone/a.txt", "file", "22"),
    e("gone/sub", "folder"),
    e("extra.txt", "file", "33"),
    e("nohash.txt", "file", null, 5),
  ]
  const r = syncDiff(local, remote)
  assert.deepEqual(r.upload, ["changed.txt", "new.txt"])
  assert.deepEqual(r.trash.map((t) => t.path), ["d/old.txt", "extra.txt", "gone"])
  // A remote folder where a local file now is: trashed, and the file uploads.
  const k = syncDiff([{ rel: "x", sha: "aa", size: 1 }], [e("x", "folder"), e("x/y", "file", "bb")])
  assert.deepEqual(k.upload, ["x"])
  assert.deepEqual(k.trash.map((t) => t.path), ["x"])
})

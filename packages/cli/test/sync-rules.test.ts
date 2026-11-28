// Two-way sync rules: every case of SyncRulesTest.kt (apps/mobile/modules/nimbus-android), plus folder-delete
// collapsing, ignore patterns, human sizes, durations, state ids and the service file quoting.
import assert from "node:assert/strict"
import { test } from "node:test"

process.env.NIMBUS_CLI_TEST = "1"
const { collapseDeletes, conflictPath, decide, durationMinutes, formatBytes, ignoreRules, massDelete, plan, safeRel, stateId, systemdQuote } = await import("../src/cli.ts")

const d = (l: string | null, r: string | null, b: string | null) => decide(l, r, b, true)
const m = (o: Record<string, string>) => new Map(Object.entries(o))

test("nothing changed does nothing", () => {
  assert.equal(d("a", "a", "a"), "NOOP")
  assert.equal(d(null, null, null), "NOOP")
})
test("a change on one side copies across", () => {
  assert.equal(d("b", "a", "a"), "UPLOAD")
  assert.equal(d("a", "b", "a"), "DOWNLOAD")
  assert.equal(d("a", null, null), "UPLOAD")
  assert.equal(d(null, "a", null), "DOWNLOAD")
})
test("changes on both sides are a conflict unless they agree", () => {
  assert.equal(d("b", "c", "a"), "CONFLICT")
  assert.equal(d("b", "c", null), "CONFLICT")
  assert.equal(d("b", "b", "a"), "ADOPT")
  assert.equal(d("b", "b", null), "ADOPT")
})
test("a delete follows only when the other side is untouched", () => {
  assert.equal(d(null, "a", "a"), "DELETE_REMOTE")
  assert.equal(d("a", null, "a"), "DELETE_LOCAL")
  assert.equal(d(null, null, "a"), "FORGET")
})
test("a change beats a delete", () => {
  assert.equal(d(null, "b", "a"), "DOWNLOAD")
  assert.equal(d("b", null, "a"), "UPLOAD")
})
test("one-way only ever uploads", () => {
  const o = (l: string | null, r: string | null, b: string | null) => decide(l, r, b, false)
  assert.equal(o("a", null, null), "UPLOAD")
  assert.equal(o("b", "a", "a"), "UPLOAD")
  assert.equal(o("a", null, "a"), "NOOP")
  assert.equal(o(null, "a", "a"), "NOOP")
  assert.equal(o(null, null, "a"), "NOOP")
})
test("conflict names keep the extension and the folder", () => {
  assert.equal(conflictPath("docs/report.docx", "Pixel 8", new Set()), "docs/report (conflict, Pixel 8).docx")
  assert.equal(conflictPath("notes", "Pixel 8", new Set()), "notes (conflict, Pixel 8)")
  assert.equal(conflictPath(".env", "Pixel 8", new Set()), ".env (conflict, Pixel 8)")
  assert.equal(conflictPath("a.tar.gz", "Pixel 8", new Set()), "a.tar (conflict, Pixel 8).gz")
  assert.equal(conflictPath("a.txt", "a/b", new Set()), "a (conflict, a_b).txt")
  assert.equal(conflictPath("a.txt", " ", new Set()), "a (conflict, computer).txt")
  assert.equal(conflictPath("a.txt", "x\ny\\z", new Set()), "a (conflict, x_y_z).txt")
  assert.equal(conflictPath("a.txt", "é".repeat(50), new Set()), `a (conflict, ${"é".repeat(40)}).txt`)
})
test("a taken conflict name gets a number", () => {
  const taken = new Set(["a (conflict, p).txt"])
  assert.equal(conflictPath("a.txt", "p", taken), "a (conflict, p, 2).txt")
  assert.equal(conflictPath("a.txt", "p", new Set([...taken, "a (conflict, p, 2).txt"])), "a (conflict, p, 3).txt")
  assert.equal(conflictPath("A.txt", "p", new Set(["a (conflict, p).txt"])), "A (conflict, p, 2).txt")
})
test("a plan covers every path in order and names conflicts", () => {
  const p = plan(
    m({ same: "1", new: "1", both: "L", "gone-remote": "1" }),
    m({ same: "1", both: "R", added: "1", "gone-local": "1" }),
    m({ same: "1", both: "0", "gone-remote": "1", "gone-local": "1" }),
    true,
    "Pixel"
  )
  assert.deepEqual(p, [
    { path: "added", kind: "DOWNLOAD" },
    { path: "both", kind: "CONFLICT", conflictPath: "both (conflict, Pixel)" },
    { path: "gone-local", kind: "DELETE_REMOTE" },
    { path: "gone-remote", kind: "DELETE_LOCAL" },
    { path: "new", kind: "UPLOAD" },
  ])
})
test("a conflict name never lands on an existing file", () => {
  const p = plan(m({ "a.txt": "L" }), m({ "a.txt": "R", "a (conflict, P).txt": "x" }), m({ "a.txt": "0" }), true, "P")
  assert.equal(p.find((a) => a.kind === "CONFLICT")!.conflictPath, "a (conflict, P, 2).txt")
})
test("a file a failed download may have cut short is replaced, not uploaded", () => {
  assert.deepEqual(plan(m({ a: "cut" }), m({ a: "R" }), m({ a: "R" }), true, "P", new Set(["a"])), [{ path: "a", kind: "DOWNLOAD" }])
  // a broken name the server doesn't have is not turned into a download
  assert.deepEqual(plan(new Map(), new Map(), m({ a: "R" }), true, "P", new Set(["a"])), [{ path: "a", kind: "FORGET" }])
})
test("many deletions at once are held back", () => {
  const del = (n: number, kind: "DELETE_REMOTE" | "DELETE_LOCAL") => Array.from({ length: n }, (_, i) => ({ path: `f${i + 1}`, kind }))
  assert.equal(massDelete(del(10, "DELETE_REMOTE"), 12), false)
  assert.equal(massDelete(del(11, "DELETE_REMOTE"), 12), true)
  assert.equal(massDelete(del(60, "DELETE_LOCAL"), 120), false)
  assert.equal(massDelete(del(61, "DELETE_LOCAL"), 120), true)
  assert.equal(massDelete([...del(5, "DELETE_LOCAL"), ...del(5, "DELETE_REMOTE")], 10), false)
})

test("folder deletes collapse into the topmost folder, or the folder stays", () => {
  const folders = new Set(["docs", "docs/old", "keep"])
  const isFolder = (p: string) => folders.has(p)
  // everything under docs goes with it: only docs is trashed, the rest is forgotten
  const a = collapseDeletes(
    [
      { path: "docs", kind: "DELETE_REMOTE" },
      { path: "docs/old", kind: "DELETE_REMOTE" },
      { path: "docs/old/a.txt", kind: "DELETE_REMOTE" },
      { path: "docs/b.txt", kind: "DELETE_REMOTE" },
      { path: "docs/gone.txt", kind: "FORGET" },
    ],
    isFolder
  )
  assert.deepEqual(a.map((x) => `${x.path}:${x.kind}`), ["docs:DELETE_REMOTE", "docs/old:FORGET", "docs/old/a.txt:FORGET", "docs/b.txt:FORGET", "docs/gone.txt:FORGET"])
  // a changed file below keeps the folder: it comes back (the server's folder, so a local create)
  const b = collapseDeletes(
    [
      { path: "keep", kind: "DELETE_REMOTE" },
      { path: "keep/x.txt", kind: "DELETE_REMOTE" },
      { path: "keep/y.txt", kind: "DOWNLOAD" },
    ],
    isFolder
  )
  assert.deepEqual(b.map((x) => `${x.path}:${x.kind}`), ["keep:DOWNLOAD", "keep/x.txt:DELETE_REMOTE", "keep/y.txt:DOWNLOAD"])
  // the local side: a new local file below keeps the folder, which goes back up
  const c = collapseDeletes(
    [
      { path: "keep", kind: "DELETE_LOCAL" },
      { path: "keep/new.txt", kind: "UPLOAD" },
    ],
    isFolder
  )
  assert.deepEqual(c.map((x) => x.kind), ["UPLOAD", "UPLOAD"])
  // a nested folder that has to stay does not stop an unrelated sibling from collapsing
  const e = collapseDeletes(
    [
      { path: "docs", kind: "DELETE_REMOTE" },
      { path: "docs/old", kind: "DELETE_REMOTE" },
      { path: "docs/old/a.txt", kind: "DOWNLOAD" },
    ],
    isFolder
  )
  assert.deepEqual(e.map((x) => x.kind), ["DOWNLOAD", "DOWNLOAD", "DOWNLOAD"])
  // deletes of different kinds under one folder never collapse
  const f = collapseDeletes(
    [
      { path: "docs", kind: "DELETE_REMOTE" },
      { path: "docs/a.txt", kind: "DELETE_LOCAL" },
    ],
    isFolder
  )
  assert.equal(f[0].kind, "DOWNLOAD")
  // massDelete counts only what is really trashed: a collapsed folder is one
  const g = collapseDeletes([{ path: "docs", kind: "DELETE_REMOTE" }, ...Array.from({ length: 30 }, (_, i) => ({ path: `docs/f${i}`, kind: "DELETE_REMOTE" as const }))], isFolder)
  assert.equal(massDelete(g, 31), false)
})

test("ignore patterns (gitignore style)", () => {
  const ign = ignoreRules(["# comment", "", "*.log", "build/", "/root.txt", "docs/*.tmp", "**/cache/", "a/**/z", "!keep.log", "name?.md"])
  // built-ins always
  for (const n of [".DS_Store", "x/Thumbs.db", "desktop.ini", "a.nimbus-part", "~$doc.docx", ".~lock.a.odt#", "x.swp"]) assert.equal(ign(n, false), true, n)
  assert.equal(ign(".nimbus-sync-trash", true), true)
  assert.equal(ign("deep/.nimbus-sync-trash/x", false), true)
  // no slash: any depth; the last match wins (! re-includes)
  assert.equal(ign("a.log", false), true)
  assert.equal(ign("x/y/a.log", false), true)
  assert.equal(ign("keep.log", false), false)
  assert.equal(ign("x/keep.log", false), false)
  // trailing slash: folders only, and it hides everything under it
  assert.equal(ign("build", true), true)
  assert.equal(ign("build", false), false)
  assert.equal(ign("src/build/out.o", false), true)
  // leading / or a middle slash: relative to the folder
  assert.equal(ign("root.txt", false), true)
  assert.equal(ign("sub/root.txt", false), false)
  assert.equal(ign("docs/a.tmp", false), true)
  assert.equal(ign("docs/x/a.tmp", false), false)
  assert.equal(ign("other/docs/a.tmp", false), false)
  // ** crosses folders
  assert.equal(ign("a/z", false), true)
  assert.equal(ign("a/b/c/z", false), true)
  assert.equal(ign("x/cache", true), true)
  assert.equal(ign("cache/y", false), true)
  // ? is one character but /
  assert.equal(ign("name1.md", false), true)
  assert.equal(ign("name.md", false), false)
  // a re-include can't bring back a file inside an ignored folder
  assert.equal(ignoreRules(["out/", "!out/keep.txt"])("out/keep.txt", false), true)
  // built-ins come first, so a later ! line can re-include one
  assert.equal(ignoreRules(["!.DS_Store"])(".DS_Store", false), false)
  assert.equal(ign("normal.txt", false), false)
})

test("human sizes", () => {
  assert.equal(formatBytes(0), "0 B")
  assert.equal(formatBytes(512), "512 B")
  assert.equal(formatBytes(1023), "1023 B")
  assert.equal(formatBytes(1024), "1.0 KB")
  assert.equal(formatBytes(1536), "1.5 KB")
  assert.equal(formatBytes(10 * 1024), "10 KB")
  assert.equal(formatBytes(1.5 * 1024 ** 2), "1.5 MB")
  assert.equal(formatBytes(12 * 1024 ** 2), "12 MB")
  assert.equal(formatBytes(9.9 * 1024 ** 3), "9.9 GB")
  assert.equal(formatBytes(3 * 1024 ** 4), "3.0 TB")
  assert.equal(formatBytes(5000 * 1024 ** 4), "5000 TB")
})

test("durations", () => {
  assert.equal(durationMinutes("90m", "--expires"), 90)
  assert.equal(durationMinutes("12h", "--expires"), 720)
  assert.equal(durationMinutes("7d", "--expires"), 10080)
  assert.equal(durationMinutes("3", "--since"), 180)
  assert.throws(() => durationMinutes("soon", "--since"), /--since is like 90m, 12h or 7d\./)
  assert.throws(() => durationMinutes("1.5d", "--expires"), /--expires is like/)
  assert.throws(() => durationMinutes("", "--expires"), /--expires is like/)
})

test("state id, safe paths, service quoting", () => {
  assert.equal(stateId("https://x", "a@b.c", "/home/u/docs", "Docs"), "d36e4592b0b86c04af040939bdd643e6124c8bdc717b7923c461f5b66d8605b4")
  assert.match(stateId("s", "e", "/l", "r"), /^[0-9a-f]{64}$/)
  assert.notEqual(stateId("s", "e", "/l", "r"), stateId("s", "e", "/l", "r2"))
  for (const p of ["a", "a/b.txt", "a b/c d", "..a/b..c"]) assert.equal(safeRel(p), true, p)
  for (const p of ["", "/etc/passwd", "../x", "a/../b", "a/./b", "a//b", "C:/x", "a\0b"]) assert.equal(safeRel(p), false, p)
  assert.equal(systemdQuote("/usr/bin/node"), "/usr/bin/node")
  assert.equal(systemdQuote("/home/my user/n$de"), '"/home/my user/n$$de"')
  assert.equal(systemdQuote('/a"b'), '"/a\\"b"')
})

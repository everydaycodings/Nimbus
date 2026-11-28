// Run: node --test lib/library-rules.test.ts
import assert from "node:assert/strict"
import { test } from "node:test"

import { BATCH, byteRange, chunk, compare, isLibKey, isUnder, libKey, parseLibKey, relTooLong, safeDir, safeRel, sha256sumHash, skipName } from "./library-rules.ts"

test("sha256sum output with an escaped name still gives the hash", () => {
  const h = "a".repeat(64)
  assert.equal(sha256sumHash(`${h}  /libraries/pics/a.jpg\n`), h)
  assert.equal(sha256sumHash(`\\${h}  /libraries/pics/a\\\\b.jpg\n`), h)
})

const ID = "0b7c3a52-1d4e-4f6a-9b8c-123456789abc"

test("key round trip keeps odd names and colons", () => {
  for (const rel of ["a.jpg", "2024/Goa trip/IMG 1.JPG", "x:y/z:.png", "日本/写真.jpg"]) {
    assert.deepEqual(parseLibKey(libKey(ID, rel)), { id: ID, rel })
  }
  assert.equal(isLibKey("dav-abc"), false)
  assert.equal(parseLibKey("dav-abc"), null)
  assert.equal(parseLibKey(`lib:${ID}:`), null)
  assert.equal(parseLibKey(`lib:${ID}x/a`), null)
})

test("traversal and symlink escapes are refused", () => {
  for (const bad of ["../x", "a/../../x", "a//b", "/abs", "a/./b", "", "a/b\0c"]) assert.equal(safeRel(bad), false, bad)
  for (const ok of ["a", "a/b/c.jpg", "..hidden/a", "a\\b"]) assert.equal(safeRel(ok), true, ok)
  assert.equal(isUnder("/libraries/pics", "/libraries/pics/a/b.jpg"), true)
  assert.equal(isUnder("/libraries/pics", "/libraries/pics"), true)
  // a sibling that shares the prefix, and a symlink that resolved elsewhere
  assert.equal(isUnder("/libraries/pics", "/libraries/pics2/a.jpg"), false)
  assert.equal(isUnder("/libraries/pics", "/etc/passwd"), false)
  assert.equal(relTooLong("a".repeat(900)), true)
  assert.equal(relTooLong("a".repeat(100)), false)
})

test("skip rules", () => {
  for (const n of [".hidden", ".thumbnails", ".Trash-1000", "@eaDir", "#recycle", "$RECYCLE.BIN", "Thumbs.db", "lost+found"])
    assert.equal(skipName(n), true, n)
  for (const n of ["IMG_1.jpg", "Trash", "my.thumbnails", "eaDir", "a@eaDir"]) assert.equal(skipName(n), false, n)
})

test("scan diff: new, changed, same", () => {
  const had = new Map([["a.jpg", { size: 10, mtime: 5 }]])
  assert.equal(compare(had.get("b.jpg"), { size: 1, mtime: 1 }), "new")
  assert.equal(compare(had.get("a.jpg"), { size: 10, mtime: 5 }), "same")
  assert.equal(compare(had.get("a.jpg"), { size: 11, mtime: 5 }), "changed")
  assert.equal(compare(had.get("a.jpg"), { size: 10, mtime: 6 }), "changed")
})

test("batches of 500", () => {
  const list = Array.from({ length: 1203 }, (_, i) => i)
  const c = chunk(list)
  assert.deepEqual(c.map((x) => x.length), [BATCH, BATCH, 203])
  assert.deepEqual(chunk([]), [])
})

test("library folder names", () => {
  assert.equal(safeDir("photos"), true)
  for (const bad of ["", ".", "..", "a/b", "a\\b"]) assert.equal(safeDir(bad), false, bad)
})

test("byte ranges", () => {
  assert.deepEqual(byteRange(undefined, 100), { start: 0, end: 99, partial: false })
  assert.deepEqual(byteRange("bytes=0-9", 100), { start: 0, end: 9, partial: true })
  assert.deepEqual(byteRange("bytes=90-", 100), { start: 90, end: 99, partial: true })
  assert.deepEqual(byteRange("bytes=90-500", 100), { start: 90, end: 99, partial: true })
  assert.deepEqual(byteRange("bytes=-10", 100), { start: 90, end: 99, partial: true })
  assert.deepEqual(byteRange("bytes=-500", 100), { start: 0, end: 99, partial: true })
  assert.equal(byteRange("bytes=100-", 100), null)
  assert.equal(byteRange("bytes=9-3", 100), null)
  assert.deepEqual(byteRange("garbage", 100), { start: 0, end: 99, partial: false })
})

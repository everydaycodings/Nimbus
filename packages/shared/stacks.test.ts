import assert from "node:assert/strict"
import { test } from "node:test"

import { burstFromName, closePairs, coverOf, groupStacks, isMotion, isMp4, liveMatch, motionName, motionTail, pairKey, pickPairs, type Cand, type StackRow } from "./stacks.ts"

const c = (id: string, name: string, o: Partial<Cand> = {}): Cand => ({ id, owner: "u", parent: "f", name, ...o })

test("live: same name and a short clip, any case", () => {
  assert.ok(liveMatch(c("v", "img_0001.MOV", { durationMs: 2900 }), c("s", "IMG_0001.HEIC")))
  assert.ok(!liveMatch(c("v", "IMG_0001.MOV", { durationMs: 4001 }), c("s", "IMG_0001.HEIC")))
  assert.ok(!liveMatch(c("v", "IMG_0001.MOV"), c("s", "IMG_0001.HEIC")), "length unknown")
  assert.ok(!liveMatch(c("v", "IMG_0001.MOV", { durationMs: 2000 }), c("s", "IMG_0002.HEIC")))
  assert.ok(!liveMatch(c("v", "IMG_0001.MOV", { durationMs: 2000 }), c("s", "IMG_0001.HEIC", { parent: "g" })))
  assert.ok(!liveMatch(c("v", "IMG_0001.MOV", { durationMs: 2000 }), c("s", "IMG_0001.PNG")))
})

test("live: equal ContentIdentifier pairs different names, even a long clip", () => {
  assert.ok(liveMatch(c("v", "IMG_E0001.MOV", { contentId: "ABC", durationMs: 9000 }), c("s", "IMG_0001.JPG", { contentId: "ABC" })))
  assert.ok(!liveMatch(c("v", "X.MOV", { contentId: "ABC" }), c("s", "Y.JPG", { contentId: "ABD" })))
  assert.ok(!liveMatch(c("v", "X.MOV", { contentId: "" }), c("s", "Y.JPG", { contentId: "" })))
})

test("pickPairs: content id first, one video per still", () => {
  const stills = [c("a", "IMG_1.HEIC", { contentId: "X" }), c("b", "IMG_2.HEIC", { contentId: "Y" })]
  const videos = [c("v1", "IMG_2.MOV", { durationMs: 1000, contentId: "X" }), c("v2", "IMG_2.MP4", { durationMs: 1000 })]
  const p = pickPairs(videos, stills)
  assert.equal(p.get("v1"), "a")
  assert.equal(p.get("v2"), "b")
  assert.equal(pickPairs([c("v3", "IMG_1.MOV", { durationMs: 500 })], [c("a", "IMG_1.HEIC"), c("a2", "img_1.jpg")]).size, 1)
})

test("motion photo tags and tail", () => {
  assert.ok(isMotion({ MotionPhoto: 1 }))
  assert.ok(isMotion({ MicroVideo: 1, MicroVideoOffset: 1000 }))
  assert.ok(isMotion({ EmbeddedVideoFile: "(Binary data 100 bytes)" }))
  assert.ok(!isMotion({ MotionPhoto: 0 }))
  assert.equal(motionTail({ MicroVideoOffset: 1234 }), 1234)
  assert.equal(motionTail({ DirectoryItemSemantic: ["Primary", "MotionPhoto"], DirectoryItemLength: [0, 777] }), 777)
  assert.equal(motionTail({ DirectoryItemSemantic: ["Primary"], DirectoryItemLength: [0] }), null)
  assert.ok(motionName("MVIMG_20200101_1.jpg") && motionName("PXL_20230101_120000123.MP.jpg") && !motionName("PXL_1.jpg"))
  const mp4 = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 1, 2, 3, 4, 5, 6])
  assert.ok(isMp4(mp4) && !isMp4(new Uint8Array(20)))
})

const r = (id: string, name: string, takenMs: number, o: Partial<StackRow> = {}): StackRow => ({ id, owner: "u", parent: "f", name, takenMs, ...o })

test("stacks: RAW + JPEG, cover is the JPEG", () => {
  const g = groupStacks([r("raw", "DSC_1.NEF", 1000), r("jpg", "dsc_1.jpg", 1000), r("other", "DSC_2.jpg", 5000)])
  assert.equal(g.length, 1)
  assert.equal(g[0].kind, "raw")
  assert.deepEqual([...g[0].ids].sort(), ["jpg", "raw"])
  assert.equal(g[0].cover, "jpg")
})

test("stacks: RAW alone, or in another folder, stays alone", () => {
  assert.equal(groupStacks([r("raw", "A.NEF", 1), r("jpg", "A.jpg", 1, { parent: "g" })]).length, 0)
  assert.equal(groupStacks([r("raw", "A.NEF", 1)]).length, 0)
})

test("stacks: burst by id, cover is the primary shot else the first taken", () => {
  const rows = [r("a", "1.jpg", 3000, { burstId: "B1" }), r("b", "2.jpg", 1000, { burstId: "B1" }), r("c", "3.jpg", 2000, { burstId: "B1", burstCover: true }), r("d", "4.jpg", 9, { burstId: "B2" })]
  const g = groupStacks(rows)
  assert.equal(g.length, 1)
  assert.deepEqual(g[0].ids, ["b", "c", "a"])
  assert.equal(g[0].cover, "c")
  assert.equal(groupStacks(rows.filter((x) => !x.burstCover))[0].cover, "b")
  assert.deepEqual(burstFromName("00000IMG_00000_BURST20201123164411530_COVER.jpg"), { id: "20201123164411530", cover: true })
  assert.equal(burstFromName("IMG_1.jpg"), null)
})

test("stacks: look-alikes within 3 s only, by CLIP pairs; each photo in one group", () => {
  const rows = [r("a", "1.jpg", 0), r("b", "2.jpg", 2000), r("c", "3.jpg", 4000), r("d", "4.jpg", 20000)]
  assert.deepEqual(closePairs(rows), [["a", "b"], ["b", "c"]])
  const g = groupStacks(rows, new Set([pairKey("a", "b"), pairKey("b", "c")]))
  assert.deepEqual(g, [{ kind: "similar", ids: ["a", "b", "c"], cover: "a" }])
  assert.equal(groupStacks(rows).length, 0, "no embeddings, no look-alike stacks")
  // already in a RAW stack: not taken again
  const m = groupStacks([r("x", "A.NEF", 0), r("y", "A.jpg", 0), r("z", "B.jpg", 1000)], new Set([pairKey("y", "z")]))
  assert.equal(m.length, 1)
  assert.equal(m[0].kind, "raw")
})

test("manual stack cover: first taken, not a RAW", () => {
  assert.equal(coverOf([r("raw", "A.NEF", 1), r("b", "B.jpg", 5), r("c", "C.heic", 3)]), "c")
  assert.equal(coverOf([r("x", "A.NEF", 9), r("y", "B.CR2", 2)]), "y")
})

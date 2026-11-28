// Run: node --test lib/hw-raw.test.ts
import assert from "node:assert/strict"
import { test } from "node:test"

import { hasEncoder, videoArgs } from "./convert/rules.ts"
import { answer, collector, isJpeg, parseMeta } from "./exiftool.ts"
import { isRaw, MEDIA_NAME_RE } from "./file-rules.ts"
import { parseQueues, takes } from "./worker-queues.ts"

test("videoArgs picks the encoder, device and quality flag per hardware mode", () => {
  const off = videoArgs("off")
  assert.deepEqual(off.pre, [])
  assert.ok(off.enc.includes("libx264") && off.enc.includes("-crf") && off.enc.includes("yuv420p"))
  const va = videoArgs("vaapi", "h264", { crf: 24 })
  assert.deepEqual(va.pre, ["-vaapi_device", "/dev/dri/renderD128"])
  assert.deepEqual(va.vf, ["format=nv12", "hwupload"])
  assert.deepEqual(va.enc, ["-c:v", "h264_vaapi", "-qp", "24"])
  const qsv = videoArgs("qsv", "h265")
  assert.ok(qsv.pre.includes("qsv=hw") && qsv.vf.at(-1) === "format=qsv")
  assert.deepEqual(qsv.enc.slice(0, 2), ["-c:v", "hevc_qsv"])
  assert.ok(qsv.enc.includes("-global_quality"))
  // -cq alone would cap NVENC at 2 Mb/s.
  assert.deepEqual(videoArgs("nvenc", "h264", { crf: 20 }).enc, ["-c:v", "h264_nvenc", "-cq", "20", "-rc", "vbr", "-b:v", "0"])
  // A target bitrate replaces the quality flag.
  assert.deepEqual(videoArgs("nvenc", "h264", { kbps: 900 }).enc, ["-c:v", "h264_nvenc", "-b:v", "900k"])
})

test("isRaw knows camera RAW names, and the timeline counts them", () => {
  for (const n of ["a.DNG", "b.cr2", "c.CR3", "d.nef", "e.arw", "f.raf", "g.x3f", "h.iiq", "i.kdc", "j.mrw", "k.srf", "l.sr2"]) assert.ok(isRaw(n), n)
  for (const n of ["a.jpg", "b.png", "c.raw.txt", "dng"]) assert.ok(!isRaw(n), n)
  assert.ok(new RegExp(MEDIA_NAME_RE, "i").test("IMG_0001.CR2"))
})

test("exiftool answers end at the ready line", () => {
  assert.equal(answer(Buffer.from("abc")), null)
  assert.equal(answer(Buffer.from("abc\n{ready}")), null)
  assert.equal(answer(Buffer.from("abc\n{ready}\n"))?.toString(), "abc\n")
  const jpg = Buffer.from([0xff, 0xd8, 0x7b, 0xff, 0xd9])
  assert.deepEqual(answer(Buffer.concat([jpg, Buffer.from("{ready}\n")])), jpg)
})

test("exiftool collector finds the ready line split across chunks", () => {
  const push = collector()
  for (const c of ["abc", "def\n{re", "ady"]) assert.equal(push(Buffer.from(c)), null)
  assert.equal(push(Buffer.from("}\n"))?.toString(), "abcdef\n")
  const one = collector()
  assert.equal(one(Buffer.from("x{ready}\n"))?.toString(), "x")
  assert.ok(isJpeg(Buffer.from([0xff, 0xd8, 0xff])) && !isJpeg(Buffer.from("abc")) && !isJpeg(null))
})

test("exiftool metadata becomes a date, GPS and an upright size", () => {
  const m = parseMeta(JSON.stringify([{ DateTimeOriginal: "2021:07:04 18:30:05", GPSLatitude: 48.85, GPSLongitude: 2.35, ImageWidth: 6000, ImageHeight: 4000, Orientation: 6 }]))
  assert.equal(m.taken?.toISOString(), "2021-07-04T18:30:05.000Z")
  assert.deepEqual(m.gps, { lat: 48.85, lng: 2.35 })
  assert.deepEqual([m.width, m.height], [4000, 6000])
  const none = parseMeta(JSON.stringify([{ DateTimeOriginal: "0000:00:00 00:00:00" }]))
  assert.equal(none.taken, null)
  assert.equal(none.gps, null)
  assert.equal(parseMeta("[{}]").taken, null)
})

test("WORKER_QUEUES: blank means every queue, a list means only those", () => {
  assert.equal(parseQueues(undefined), null)
  assert.equal(parseQueues(" , "), null)
  const q = parseQueues("library, scan,transcode,convert")
  assert.ok(takes(q, "convert") && takes(q, "library") && !takes(q, "jobs") && !takes(q, "derive"))
  assert.ok(takes(null, "anything"))
})

test("hasEncoder reads ffmpeg -encoders, so AV1 on an old ffmpeg goes to software", () => {
  const list = " V....D libx264              libx264 H.264\n V....D h264_vaapi           H.264/AVC (VAAPI)\n V....D h264_nvenc           NVIDIA NVENC\n"
  assert.ok(hasEncoder(list, "vaapi", "h264"))
  assert.ok(!hasEncoder(list, "vaapi", "av1"))
  assert.ok(!hasEncoder(list, "nvenc", "av1"))
  assert.ok(!hasEncoder(list, "qsv", "h264"))
})

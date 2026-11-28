import assert from "node:assert/strict"
import { test } from "node:test"

import { END, frame, needsScan, parseReply, publicBlock, tooBig } from "./scan-rules.ts"

test("frame: length prefix then bytes; END is zero length", () => {
  const f = frame(new Uint8Array([1, 2, 3]))
  assert.deepEqual([...f], [0, 0, 0, 3, 1, 2, 3])
  assert.deepEqual([...END], [0, 0, 0, 0])
})

test("parseReply", () => {
  assert.deepEqual(parseReply("stream: OK\0"), { state: "clean" })
  assert.deepEqual(parseReply("stream: Eicar-Test-Signature FOUND\0"), { state: "infected", virus: "Eicar-Test-Signature" })
  assert.deepEqual(parseReply("stream: Win.Test.EICAR_HDB-1 FOUND"), { state: "infected", virus: "Win.Test.EICAR_HDB-1" })
  assert.equal(parseReply("stream: Heuristics.Encrypted.Zip FOUND\0").state, "unscannable")
  assert.equal(parseReply("INSTREAM size limit exceeded. ERROR\0").state, "too_big")
  assert.throws(() => parseReply("Can't open file ERROR\0"))
  assert.throws(() => parseReply(""))
})

test("size limit", () => {
  assert.equal(tooBig(1024 ** 3 + 1, 1024 ** 3), true)
  assert.equal(tooBig(1024 ** 3, 1024 ** 3), false)
})

test("publicBlock: only clean is served while scanning is on", () => {
  assert.equal(publicBlock("clean", true), null)
  assert.match(publicBlock(null, true)!, /Still checking/)
  assert.match(publicBlock("too_big", true)!, /couldn't be checked/)
  assert.match(publicBlock("unscannable", true)!, /couldn't be checked/)
  assert.equal(publicBlock(null, false), null)
  assert.equal(publicBlock("too_big", false), null)
  assert.match(publicBlock("infected", false)!, /virus/)
  assert.match(publicBlock("infected", true)!, /virus/)
})

test("needsScan: pending, or clean for over a week while under a month old", () => {
  const now = Date.parse("2026-11-27T00:00:00Z")
  const d = (days: number) => new Date(now - days * 86_400_000)
  assert.equal(needsScan({ state: null, scannedAt: null, createdAt: d(100) }, now), true)
  assert.equal(needsScan({ state: "clean", scannedAt: d(8), createdAt: d(20) }, now), true)
  assert.equal(needsScan({ state: "clean", scannedAt: d(3), createdAt: d(20) }, now), false)
  assert.equal(needsScan({ state: "clean", scannedAt: d(40), createdAt: d(60) }, now), false)
  assert.equal(needsScan({ state: "clean", virus: "Eicar", scannedAt: d(8), createdAt: d(20) }, now), false)
  assert.equal(needsScan({ state: "infected", scannedAt: d(40), createdAt: d(20) }, now), false)
})

test("scanStream: with clamd down the bucket stream is never opened; a failed scan destroys it", async () => {
  const { createServer } = await import("node:net")
  const { scanStream } = await import("./clamd.ts")
  // Nothing listens on a port we just closed.
  const probe = createServer()
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r))
  const port = (probe.address() as { port: number }).port
  await new Promise((r) => probe.close(r))
  process.env.CLAMD_HOST = "127.0.0.1"
  process.env.CLAMD_PORT = String(port)
  let opened = false
  await assert.rejects(scanStream(async () => ((opened = true), (async function* () {})())))
  assert.equal(opened, false)
  // clamd hangs up after the command: the body opened for it is destroyed.
  const rude = createServer((s) => s.once("data", () => s.destroy()))
  await new Promise<void>((r) => rude.listen(0, "127.0.0.1", r))
  process.env.CLAMD_PORT = String((rude.address() as { port: number }).port)
  let destroyed = false
  const body = Object.assign(
    (async function* () {
      for (;;) {
        yield new Uint8Array(65536)
        await new Promise((r) => setTimeout(r, 5))
      }
    })(),
    { destroy: () => void (destroyed = true) }
  )
  await assert.rejects(scanStream(async () => body))
  assert.equal(destroyed, true)
  rude.close()
})

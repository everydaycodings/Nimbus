// A small clamd client over TCP (the clamav compose service). Files are streamed with INSTREAM, so
// the scanner never needs the bucket. No `@/` imports and no server-only, so the worker and the app share it.
import { connect } from "node:net"

import { END, frame, parseReply, type Verdict } from "./scan-rules.ts"

const address = () => ({ host: process.env.CLAMD_HOST || "clamav", port: Number(process.env.CLAMD_PORT) || 3310 })

// One NUL-terminated command ("PING", "VERSION"), one reply.
export function command(cmd: string, timeoutMs = 10_000) {
  return new Promise<string>((resolve, reject) => {
    const sock = connect(address())
    let reply = ""
    sock.setTimeout(timeoutMs, () => sock.destroy(new Error("clamd didn't answer in time.")))
    sock.on("connect", () => sock.write(`z${cmd}\0`))
    sock.on("data", (d) => (reply += d))
    sock.on("error", reject)
    sock.on("close", () => resolve(reply.replace(/\0+$/, "").trim()))
  })
}

export async function ping() {
  const r = await command("PING")
  if (r !== "PONG") throw new Error(`clamd answered “${r}”.`)
}

// "ClamAV 1.4.2/27000/Tue Nov 25 ..."
export const version = () => command("VERSION")

// Streams the body `open` gives to clamd and returns its verdict. `idleMs` is how long clamd may stay silent
// (a big archive can take a while, but reading the bucket keeps data moving). The body is opened only once
// clamd is connected and destroyed on any failure, so a clamd outage doesn't leak bucket sockets.
type Body = AsyncIterable<Uint8Array> & { destroy?: () => void }
export function scanStream(open: () => Promise<Body>, idleMs = 120_000) {
  return new Promise<Verdict>((resolve, reject) => {
    const sock = connect(address())
    let reply = ""
    let done = false
    let body: Body | undefined
    const finish = (err?: Error) => {
      if (done) return
      done = true
      sock.destroy()
      body?.destroy?.()
      if (err) return reject(err)
      try {
        resolve(parseReply(reply))
      } catch (e) {
        reject(e)
      }
    }
    sock.setTimeout(idleMs, () => finish(new Error("clamd didn't answer in time.")))
    // clamd answers early when the stream is over its StreamMaxLength, so a reply ends the job too.
    sock.on("data", (d) => {
      reply += d
      if (reply.includes("\0")) finish()
    })
    sock.on("error", (e) => finish(reply ? undefined : e))
    sock.on("close", () => finish(reply ? undefined : new Error("clamd closed the connection.")))
    sock.on("connect", async () => {
      try {
        body = await open()
        if (done) return body.destroy?.()
        sock.write("zINSTREAM\0")
        for await (const chunk of body) {
          if (done) return
          if (!sock.write(frame(chunk)))
            await new Promise((r) => (sock.once("drain", r), sock.once("close", r)))
        }
        if (!done) sock.write(END)
      } catch (e) {
        finish(e as Error)
      }
    })
  })
}

import {
  CopyObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3"
import { Upload } from "@aws-sdk/lib-storage"
import { getSignedUrl } from "@aws-sdk/s3-request-presigner"
import { execFile } from "node:child_process"
import { randomBytes } from "node:crypto"
import { createReadStream } from "node:fs"
import { readFile, realpath, stat } from "node:fs/promises"
import { join, resolve } from "node:path"
import { Readable } from "node:stream"
import { promisify } from "node:util"
import { lookup } from "mime-types"
import postgres from "postgres"

import { byteRange, isLibKey, isUnder, parseLibKey, safeRel, sha256sumHash } from "./library-rules.ts"
import { nice } from "./nice.ts"
import { QUALITIES, motionKey, previewKey, renditionKey } from "./playback-rules.ts"
import { enqueue } from "./redis.ts"
import { contentDisposition, signToken } from "./upload-rules.ts"

const env = process.env

export const BUCKET = env.S3_BUCKET!

// Missing keys fall back to the SDK's default chain (IAM roles and so on).
export const s3 = new S3Client({
  endpoint: env.S3_ENDPOINT || undefined,
  region: env.S3_REGION || "us-east-1",
  forcePathStyle: env.S3_FORCE_PATH_STYLE === "true",
  credentials: env.S3_ACCESS_KEY
    ? { accessKeyId: env.S3_ACCESS_KEY, secretAccessKey: env.S3_SECRET_KEY! }
    : undefined,
})

// External libraries (P4): a `lib:<libraryId>:<relPath>` key is a file on the server's disk, read-only, under
// LIBRARIES_ROOT/<library.dir>/. Every byte reader below branches on it, so the ~40 callers need no change; writers
// refuse it. Derived objects (thumbs/, previews, copies) are ordinary S3 objects keyed by thumbKey() and friends.
const libRoot = () => resolve(env.LIBRARIES_ROOT || "/libraries")

// The folder name for a library id. ponytail: its own one-connection pool (s3.ts is shared by the app and the worker,
// which have different db clients) and a minute of cache; a deleted library may serve reads for up to a minute.
let pg: postgres.Sql | undefined
const dirs = new Map<string, { dir: string | null; at: number }>()
async function libDir(id: string) {
  const hit = dirs.get(id)
  if (hit && Date.now() - hit.at < 60_000) return hit.dir
  pg ??= postgres(env.DATABASE_URL!, { max: 1, idle_timeout: 30 })
  const [row] = await pg<{ dir: string }[]>`select dir from libraries where id::text = ${id}`
  dirs.set(id, { dir: row?.dir ?? null, at: Date.now() })
  return row?.dir ?? null
}

const gone = (m: string) => Object.assign(new Error(m), { name: "NoSuchKey", $metadata: { httpStatusCode: 404 } })
const readOnly = (key: string) =>
  Object.assign(new Error(`${key.split(":").slice(2).join(":") || "This file"} is in a library, which is read-only.`), { name: "ReadOnlyLibrary" })

// The file's real path on disk. Refuses a path that resolves (through a symlink) outside the library's folder.
export async function localPath(key: string) {
  const p = parseLibKey(key)
  if (!p || !safeRel(p.rel)) throw gone("Not a library file.")
  const dir = await libDir(p.id)
  if (!dir) throw gone("That library is gone.")
  const root = await realpath(join(libRoot(), dir)).catch(() => {
    throw gone("The library's folder is not there.")
  })
  const full = await realpath(join(root, p.rel)).catch(() => {
    throw gone("The file is not there.")
  })
  if (!isUnder(root, full)) throw Object.assign(new Error("That path leaves the library."), { name: "AccessDenied" })
  return full
}

const libBody = (path: string, start?: number, end?: number) =>
  Readable.toWeb(createReadStream(path, start === undefined ? undefined : { start, end })) as unknown as ReadableStream<Uint8Array>

// SHA-256 of a library file by `sha256sum` at the lowest priority, so hashing a big library never hogs the worker.
export async function sha256Lib(key: string) {
  const [cmd, args] = nice("sha256sum", [await localPath(key)])
  const { stdout } = await promisify(execFile)(cmd, args, { maxBuffer: 1024 * 1024 })
  return sha256sumHash(stdout)
}

// What ffmpeg (or exiftool) opens: the file's path for a library file, else a presigned URL.
export async function mediaSrc(key: string, filename: string, o?: Parameters<typeof presignGet>[2]) {
  return isLibKey(key) ? localPath(key) : presignGet(key, filename, o)
}

export async function presignGet(
  key: string,
  filename: string,
  {
    inline = false,
    expiresIn = 3600,
    type,
    internal = false,
  }: { inline?: boolean; expiresIn?: number; type?: string; internal?: boolean } = {}
) {
  // A library file is served by the app itself (app/api/lib/blob), signed like a S3 URL. `internal`: an address the
  // AI service can reach (APP_INTERNAL_URL), not the public one.
  if (isLibKey(key)) {
    const base = ((internal && env.APP_INTERNAL_URL) || env.BETTER_AUTH_URL || "http://localhost:3000").replace(/\/$/, "")
    const t = signToken("lib-blob", { k: key, d: contentDisposition(filename, inline), y: type }, expiresIn * 1000)
    return `${base}/api/lib/blob?t=${encodeURIComponent(t)}`
  }
  return getSignedUrl(
    s3,
    new GetObjectCommand({
      Bucket: BUCKET,
      Key: key,
      ResponseContentDisposition: contentDisposition(filename, inline),
      ResponseContentType: type,
    }),
    { expiresIn }
  )
}

// The object's size, or null if it isn't there.
export async function headSize(key: string) {
  if (isLibKey(key))
    return stat(await localPath(key)).then(
      (s) => s.size,
      (e) => {
        if (e.name === "NoSuchKey" || e.code === "ENOENT") return null
        throw e
      }
    )
  try {
    const r = await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }))
    return r.ContentLength ?? 0
  } catch (e) {
    if (
      (e as { $metadata?: { httpStatusCode?: number } }).$metadata
        ?.httpStatusCode === 404
    )
      return null
    throw e
  }
}

export async function getStream(key: string) {
  if (isLibKey(key)) return libBody(await localPath(key))
  const r = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }))
  return r.Body!.transformToWebStream()
}

// `range` is an HTTP Range header passed straight to S3.
export async function getRange(key: string, range?: string) {
  if (isLibKey(key)) {
    const path = await localPath(key)
    const size = (await stat(path)).size
    const r = byteRange(range, size)
    if (!r) throw Object.assign(new Error("The requested range is not satisfiable."), { name: "InvalidRange" })
    if (!size) return { body: libBody(path), length: 0, contentRange: undefined }
    return {
      body: libBody(path, r.start, r.end),
      length: r.end - r.start + 1,
      contentRange: r.partial ? `bytes ${r.start}-${r.end}/${size}` : undefined,
    }
  }
  const r = await s3.send(
    new GetObjectCommand({ Bucket: BUCKET, Key: key, Range: range })
  )
  return {
    body: r.Body!.transformToWebStream(),
    length: r.ContentLength,
    contentRange: r.ContentRange,
  }
}

// Multipart, so a body of any size streams through in 8 MB parts.
export async function putStream(
  key: string,
  body: ReadableStream<Uint8Array>,
  type: string
) {
  if (isLibKey(key)) throw readOnly(key)
  await new Upload({
    client: s3,
    params: { Bucket: BUCKET, Key: key, Body: body, ContentType: type },
    partSize: 8 * 1024 * 1024,
  }).done()
}

// The browser or the worker makes thumbnails; one object holds the thumbnail
// of every version that shares `key`.
export const thumbKey = (key: string) => `thumbs/${key}.webp`

export async function deleteObject(key: string) {
  if (isLibKey(key)) throw readOnly(key)
  await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key }))
}

// Server-side copy, so a transfer gets its own object without the bytes passing here.
// ponytail: one CopyObject call, which S3 caps at 5 GB; use multipart copy if bigger files get sent.
export async function copyObject(from: string, to: string) {
  if (isLibKey(to)) throw readOnly(to)
  // From a library file: no S3 object to copy, so the bytes stream through.
  if (isLibKey(from)) return putStream(to, await getStream(from), lookup(from) || "application/octet-stream")
  await s3.send(
    new CopyObjectCommand({
      Bucket: BUCKET,
      Key: to,
      CopySource: `${BUCKET}/${encodeURIComponent(from)}`,
    })
  )
}

// The key a copy of `key` stores. Copies share an S3 object (deletes are reference-counted), but a library file is
// the disk file itself, so its copy gets its own object; null when the file is gone from the disk (offline).
export async function keyForCopy(key: string) {
  if (!isLibKey(key)) return key
  const to = randomBytes(16).toString("hex")
  try {
    await copyObject(key, to)
    return to
  } catch (e) {
    if ((e as Error).name === "NoSuchKey") return null
    throw e
  }
}

export async function putObject(key: string, body: Uint8Array, type: string) {
  if (isLibKey(key)) throw readOnly(key)
  await s3.send(
    new PutObjectCommand({
      Bucket: BUCKET,
      Key: key,
      Body: body,
      ContentType: type,
    })
  )
}

export async function getText(key: string) {
  if (isLibKey(key)) return readFile(await localPath(key), "utf8")
  const r = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }))
  return r.Body!.transformToString()
}

// What Nimbus makes from an object: its thumbnail, preview, motion clip and video copies.
export const derivedKeys = (k: string) => [thumbKey(k), previewKey(k), motionKey(k), ...QUALITIES.map((q) => renditionKey(k, q))]

// Deletes the objects, the `.info` files tusd keeps beside them and their
// thumbnails and video copies, in the worker (/api/jobs), retried until S3 takes it. The rows are
// already gone, so with Redis away it's tried once from here.
// Anything that slips through is caught by the weekly orphan sweep (lib/orphan-sweep.ts).
export async function deleteKeys(keys: string[]) {
  // A library file's own key is never deleted (it is the disk file); only what Nimbus made from it.
  const all = [...new Set(keys)].flatMap((k) => [...(isLibKey(k) ? [] : [k, `${k}.info`]), ...derivedKeys(k)])
  for (let i = 0; i < all.length; i += 1000) {
    const batch = all.slice(i, i + 1000)
    await enqueue("delete-keys", { keys: batch }).catch(() =>
      removeObjects(batch).catch((e) => console.error("S3 delete failed", e))
    )
  }
}

// At most 1000 keys. Throws on any failure; deleting a missing key isn't one.
export async function removeObjects(keys: string[]) {
  const r = await s3.send(
    new DeleteObjectsCommand({
      Bucket: BUCKET,
      Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true },
    })
  )
  if (r.Errors?.length)
    throw new Error(
      `S3 kept ${r.Errors.length} objects: ${r.Errors[0].Code} ${r.Errors[0].Message}`
    )
}

// The objects directly under `prefix` ("" for the bucket's root), not in
// deeper "folders", a page of 1000 at a time.
export async function listKeys(prefix = "") {
  const out: { key: string; size: number; lastModified: number }[] = []
  let token: string | undefined
  do {
    const r = await s3.send(
      new ListObjectsV2Command({
        Bucket: BUCKET,
        Prefix: prefix || undefined,
        Delimiter: "/",
        ContinuationToken: token,
      })
    )
    for (const o of r.Contents ?? [])
      out.push({
        key: o.Key!,
        size: o.Size ?? 0,
        lastModified: o.LastModified?.getTime() ?? 0,
      })
    token = r.IsTruncated ? r.NextContinuationToken : undefined
  } while (token)
  return out
}

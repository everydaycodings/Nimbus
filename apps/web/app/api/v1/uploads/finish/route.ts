import { z } from "zod"

import { done, json, withFiles } from "@/lib/api"
import * as svc from "@/lib/services/uploads"

const Body = z
  .object({
    // The tus upload's URL (its Location header), or just its id.
    uploadUrl: z.string().optional(),
    uploadId: z.string().optional(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/).nullish(),
    // From a Google Takeout sidecar (the CLI's --takeout). takenAt is an ISO time.
    meta: z
      .object({
        takenAt: z.string().datetime({ offset: true }).optional(),
        lat: z.number().min(-90).max(90).optional(),
        lng: z.number().min(-180).max(180).optional(),
        description: z.string().max(2000).optional(),
      })
      .optional(),
    // Put the photo in my album of this name (made on first use).
    album: z.string().max(80).optional(),
  })
  .refine((b) => b.uploadUrl || b.uploadId, "Send uploadUrl or uploadId.")

// Step 3, after tus says the last byte landed. Idempotent; the server's tus
// hook finishes it too. Sending sha256 stores it for POST /uploads/exists and
// reports a `duplicateOf` when the same bytes are already in my files.
export const POST = (req: Request) =>
  withFiles(req, async (me) => {
    const b = await json(req, Body)
    if (b instanceof Response) return b
    return done(
      await svc.finishUpload(me, b.uploadUrl ?? `/${b.uploadId}`, b.sha256, {
        meta: b.meta,
        album: b.album,
      })
    )
  })

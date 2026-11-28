import { notFound, withMember } from "@/lib/api"
import { liveUrl } from "@/lib/stacks"

// A short-lived storage URL for a Live Photo's video, or a Motion Photo's clip. 404 when the photo has none.
export const GET = (_: Request, { params }: { params: Promise<{ id: string }> }) =>
  withMember(async (me) => {
    const url = await liveUrl(me, (await params).id)
    return url ? Response.json({ url }) : notFound("That clip")
  })

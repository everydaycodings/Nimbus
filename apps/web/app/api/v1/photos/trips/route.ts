import { withMember } from "@/lib/api"
import { suggestedTrips } from "@/lib/services/photo-meta"

// Trips to make into albums: 15+ photos in one city away from home within 14 days.
export const GET = () => withMember(async (me) => Response.json({ trips: await suggestedTrips(me) }))

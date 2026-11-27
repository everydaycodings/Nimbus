import { withMember } from "@/lib/api"
import { placeCities } from "@/lib/services/photo-meta"

// My photos by country, then city, with counts and a cover photo. Only my own, like the map.
export const GET = () => withMember(async (me) => Response.json({ countries: await placeCities(me) }))

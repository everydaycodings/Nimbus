import { eq } from "drizzle-orm"

import { PhotosTimeline } from "@/components/photos-timeline"
import { db } from "@/lib/db"
import { geoPlaces } from "@/lib/db/schema"
import { listPhotos } from "@/lib/files"
import { getPartners } from "@/lib/services/partners"
import { requireMember } from "@/lib/session"
import { getSettings } from "@/lib/signup"

export const metadata = { title: "Photos · Nimbus" }

// `?place=<geo place id>`: my photos of one city (from Places).
export default async function PhotosPage({ searchParams }: { searchParams: Promise<{ place?: string }> }) {
  const me = await requireMember()
  const id = Number((await searchParams).place)
  const [first, settings, partner, named] = await Promise.all([
    listPhotos(me.id, 500, undefined, true, id > 0 ? { place: id } : {}),
    getSettings(),
    getPartners(me),
    id > 0 ? db.select({ name: geoPlaces.name, country: geoPlaces.country }).from(geoPlaces).where(eq(geoPlaces.id, id)) : [],
  ])
  const partners = partner.incoming.filter((p) => p.status === "active")
  const place = named[0] && { id, label: `${named[0].name}, ${named[0].country}` }
  return <PhotosTimeline key={id || "all"} first={first} mapOn={settings.mapEnabled} partners={partners} place={place} />
}

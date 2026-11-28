// A photo's date, place name and rating: what the details panel shows and edits, the Places country → city list and
// trip suggestions. Place names come from the photo's GPS, so all of it is the owner's alone.
import "server-only"

import { and, eq, inArray, sql, type SQL } from "drizzle-orm"
import { z } from "zod"
import { suggestTrips } from "@nimbus/shared/photo-meta"
import type { CityPlaces, PhotoMeta, PhotoMetaRequest, TripSuggestion } from "@nimbus/shared/api"

import { db } from "@/lib/db"
import { fileVersions, geoPlaces, nodes } from "@/lib/db/schema"
import { UUID, ownMedia, photoWhen } from "@/lib/files"
import type { Me } from "@/lib/session"

const iso = (col: typeof fileVersions.takenAt | ReturnType<typeof sql>) => sql<string>`to_char(${col} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`

export async function photoMeta(versionId: string): Promise<PhotoMeta | null> {
  const [r] = await db
    .select({
      takenAt: iso(fileVersions.takenAt) as SQL<string | null>,
      tzOffset: fileVersions.tzOffset,
      rating: fileVersions.rating,
      description: fileVersions.description,
      dateSource: fileVersions.dateSource,
      gpsSource: fileVersions.gpsSource,
      lat: fileVersions.lat,
      lng: fileVersions.lng,
      city: geoPlaces.name,
      admin1: geoPlaces.admin1,
      country: geoPlaces.country,
    })
    .from(fileVersions)
    .leftJoin(geoPlaces, eq(geoPlaces.id, fileVersions.placeId))
    .where(eq(fileVersions.id, versionId))
  if (!r) return null
  const { city, admin1, country, ...rest } = r
  return { ...rest, place: city && country ? { city, admin1, country } : null }
}

// What PATCH /api/v1/photos/meta and the setPhotoMeta server action accept.
export const photoMetaBody = z
  .object({
    ids: z.array(z.string()).min(1).max(5000),
    takenAt: z.string().datetime().optional(),
    shiftMinutes: z.number().int().min(-5_256_000).max(5_256_000).optional(),
    tzOffset: z.number().int().min(-720).max(840).nullable().optional(),
    lat: z.number().min(-90).max(90).optional(),
    lng: z.number().min(-180).max(180).optional(),
    clearLocation: z.boolean().optional(),
    rating: z.number().int().min(0).max(5).optional(),
    description: z.string().max(2000).nullable().optional(),
  })
  .refine((b) => !(b.takenAt && b.shiftMinutes), "Send takenAt or shiftMinutes, not both.")
  .refine((b) => (b.lat === undefined) === (b.lng === undefined), "Send lat and lng together.")

// Sets date, zone, location, rating or description on the owner's photos, as the user (nothing else may replace it
// later). A new location clears the place name; the worker finds the new one.
export async function updatePhotoMeta(me: Me, b: PhotoMetaRequest): Promise<{ updated: number }> {
  const ids = [...new Set(b.ids)].filter((id) => UUID.test(id)).slice(0, 5000)
  const set: Record<string, unknown> = {}
  if (b.takenAt) set.takenAt = new Date(b.takenAt)
  else if (b.shiftMinutes) set.takenAt = sql`coalesce(${fileVersions.takenAt}, ${fileVersions.createdAt}) + make_interval(mins => ${Math.round(b.shiftMinutes)})`
  if (set.takenAt) set.dateSource = "user"
  if (b.tzOffset !== undefined) set.tzOffset = b.tzOffset
  if (b.clearLocation || (b.lat != null && b.lng != null)) {
    set.lat = b.clearLocation ? null : b.lat
    set.lng = b.clearLocation ? null : b.lng
    set.gpsSource = "user"
    set.placeId = null
  }
  if (b.rating !== undefined) {
    set.rating = b.rating >= 1 ? b.rating : null
    set.ratingSource = "user"
  }
  if (b.description !== undefined) {
    set.description = b.description?.replace(/\0/g, "").trim() || null
    set.descriptionSource = "user"
  }
  if (!ids.length || !Object.keys(set).length) return { updated: 0 }
  const rows = await db
    .update(fileVersions)
    .set(set)
    .where(
      inArray(
        fileVersions.id,
        db
          .select({ v: nodes.currentVersionId })
          .from(nodes)
          .where(and(inArray(nodes.id, ids), ownMedia(me.id)))
      )
    )
    .returning({ id: fileVersions.id })
  return { updated: rows.length }
}

// My photos by country and city (GeoNames names), biggest first, each with its newest photo as the cover.
export async function placeCities(me: Me): Promise<CityPlaces[]> {
  const rows = await db
    .select({
      placeId: geoPlaces.id,
      city: geoPlaces.name,
      admin1: geoPlaces.admin1,
      country: geoPlaces.country,
      cc: geoPlaces.cc,
      count: sql<number>`count(*)`.mapWith(Number),
      cover: sql<string>`(array_agg(${nodes.id} order by ${photoWhen} desc))[1]`,
      version: sql<string | null>`(array_agg(${nodes.currentVersionId} order by ${photoWhen} desc))[1]`,
      thumb: sql<string | null>`(array_agg(${fileVersions.thumb} order by ${photoWhen} desc))[1]`,
    })
    .from(nodes)
    .innerJoin(fileVersions, eq(fileVersions.id, nodes.currentVersionId))
    .innerJoin(geoPlaces, eq(geoPlaces.id, fileVersions.placeId))
    .where(ownMedia(me.id))
    .groupBy(geoPlaces.id)
  const countries = new Map<string, CityPlaces>()
  for (const r of rows) {
    const c = countries.get(r.cc) ?? { cc: r.cc, country: r.country, count: 0, cities: [] }
    c.count += r.count
    c.cities.push({ placeId: r.placeId, city: r.city, admin1: r.admin1, count: r.count, cover: { id: r.cover, version: r.version, thumb: r.thumb } })
    countries.set(r.cc, c)
  }
  for (const c of countries.values()) c.cities.sort((a, b) => b.count - a.count)
  return [...countries.values()].sort((a, b) => b.count - a.count)
}

// Runs of 15+ photos in one city away from home (the most common city) within 14 days, newest first, for the Albums page.
// ponytail: reads up to 50,000 located photos each time; cache or aggregate in SQL for bigger libraries.
export async function suggestedTrips(me: Me): Promise<TripSuggestion[]> {
  const rows = await db
    .select({ id: nodes.id, takenAt: iso(photoWhen), city: geoPlaces.name, cc: geoPlaces.cc })
    .from(nodes)
    .innerJoin(fileVersions, eq(fileVersions.id, nodes.currentVersionId))
    .innerJoin(geoPlaces, eq(geoPlaces.id, fileVersions.placeId))
    .where(ownMedia(me.id))
    .limit(50000)
  // A city name in two countries stays two places.
  const trips = suggestTrips(rows.map((r) => ({ id: r.id, takenAt: r.takenAt, city: `${r.city}|${r.cc}` })))
  return trips.slice(0, 6).map((t) => ({ city: t.city.split("|")[0], from: t.from, to: t.to, ids: t.ids }))
}

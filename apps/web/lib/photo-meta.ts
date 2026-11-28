// Writes date, location, rating and description onto a version with the source rule: a value from a lower source
// (exif < xmp < sidecar < user, see @nimbus/shared/photo-meta) never replaces one from a higher source, and a missing
// value never blanks an existing one. No `@/` imports: the worker, the upload finish route and the photos API all call it.
// `sql` is a postgres.js client (the worker's, or `db.$client` in the app).
import type postgres from "postgres"
import type { MetaSource } from "@nimbus/shared/photo-meta"

export type PhotoMeta = {
  takenAt?: Date | null
  tzOffset?: number | null
  lat?: number | null
  lng?: number | null
  rating?: number | null
  description?: string | null
}

// Rank of a source in SQL, matching mayOverwrite: a null source is below all of them.
const RANKS = ["exif", "xmp", "sidecar", "user"]
const DATE_RANKS = ["sidecar", "exif", "xmp", "user"]

export async function applyMeta(sql: postgres.Sql, versionId: string, meta: PhotoMeta, source: MetaSource) {
  const rank = sql`array_position(${RANKS}::text[], ${source}::text)`
  const may = (col: string) => sql`coalesce(array_position(${RANKS}::text[], ${sql(col)}), 0) <= ${rank}`
  // As text: the app passes drizzle's client, which doesn't serialize Date values (the worker's does).
  const taken = meta.takenAt ? meta.takenAt.toISOString() : null
  // A sidecar's date (Google Takeout) is a real instant, while EXIF, XMP and edits keep the wall-clock time the photo
  // was taken. So for the date a sidecar ranks lowest: it fills a gap, and the photo's own EXIF replaces it later.
  const mayDate = sql`coalesce(array_position(${DATE_RANKS}::text[], date_source), 0)
    <= array_position(${DATE_RANKS}::text[], ${source}::text)`
  const gps = meta.lat != null && meta.lng != null
  const rating = meta.rating != null && meta.rating >= 1 && meta.rating <= 5 ? meta.rating : null
  // Postgres text can't hold NUL. The first source to give a description keeps it, unless the user edited (or cleared) it.
  const description = meta.description?.replace(/\0/g, "").trim() || null
  const mayDesc = sql`${description}::text is not null and description is null and description_source is distinct from 'user'`
  await sql`update file_versions set
    taken_at = case when ${taken}::timestamptz is not null and ${mayDate} then ${taken}::timestamptz else taken_at end,
    tz_offset = case when ${taken}::timestamptz is not null and ${mayDate} then coalesce(${meta.tzOffset ?? null}::int, tz_offset) else tz_offset end,
    date_source = case when ${taken}::timestamptz is not null and ${mayDate} then ${source} else date_source end,
    lat = case when ${gps} and ${may("gps_source")} then ${meta.lat ?? null}::double precision else lat end,
    lng = case when ${gps} and ${may("gps_source")} then ${meta.lng ?? null}::double precision else lng end,
    place_id = case when ${gps} and ${may("gps_source")} then null else place_id end,
    gps_source = case when ${gps} and ${may("gps_source")} then ${source} else gps_source end,
    rating = case when ${rating}::int is not null and ${may("rating_source")} then ${rating}::smallint else rating end,
    rating_source = case when ${rating}::int is not null and ${may("rating_source")} then ${source} else rating_source end,
    description = case when ${mayDesc} then ${description}::text else description end,
    description_source = case when ${mayDesc} then ${source} else description_source end
    where id = ${versionId}`
}

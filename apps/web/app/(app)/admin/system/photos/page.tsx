import {
  AdminPage,
  Section,
  SettingRow,
  SettingsForm,
  resettable,
} from "@/components/admin/setting"
import { SubmitButton } from "@/components/submit-button"
import { Input } from "@/components/ui/input"
import { db } from "@/lib/db"
import { geoPlaces } from "@/lib/db/schema"
import { getSettings } from "@/lib/signup"
import { refreshPlaceNames, setMap } from "../../actions"

export const metadata = { title: "Photos · Admin · Nimbus" }

const CHECK = "size-4 shrink-0 accent-primary self-start sm:self-end"

export default async function PhotosAdminPage() {
  const s = await getSettings()
  const reset = resettable(s)
  const places = await db.$count(geoPlaces)

  return (
    <AdminPage
      title="Photos"
      description="The Places map shows each member's own photos that have a location, and place names (Ooty, Tamil Nadu, India) come from a list kept on this server. Locations stay on this server; only the map tiles come from outside."
    >
      <SettingsForm action={setMap}>
        <SettingRow
          id="map-enabled"
          label="Show the Places map"
          htmlFor="mapEnabled"
          hint="Off hides Places on the web and in the app. Photos keep their locations."
          tip={{
            does: "Turns the Places map in Photos on or off.",
            affects: "Everyone, within a minute for the app.",
            default: "On",
          }}
          reset={reset("mapEnabled")}
        >
          <input
            type="checkbox"
            id="mapEnabled"
            name="mapEnabled"
            defaultChecked={s.mapEnabled}
            className={CHECK}
          />
        </SettingRow>
        <SettingRow
          id="map-style"
          label="Map style URL"
          htmlFor="mapStyleUrl"
          hint="A MapLibre style. The default is OpenFreeMap, so browsers and phones fetch map tiles from tiles.openfreemap.org, a third party that sees those requests (not your photos or their locations). Use your own tile server to avoid that."
          tip={{
            does: "Where the map's style and tiles come from.",
            affects: "The map on the web and in the app.",
            default: "https://tiles.openfreemap.org/styles/liberty",
            example: "https://tiles.example.com/styles/basic/style.json",
          }}
          reset={reset("mapStyleUrl")}
        >
          <Input
            id="mapStyleUrl"
            name="mapStyleUrl"
            type="url"
            defaultValue={s.mapStyleUrl}
            autoComplete="off"
            spellCheck={false}
          />
        </SettingRow>
      </SettingsForm>
      <Section>
        <SettingRow
          id="place-names"
          label="Place names"
          hint={
            places
              ? `${places.toLocaleString()} places (GeoNames, towns of 1,000 people or more). Last refreshed ${s.geonamesAt ? s.geonamesAt.toLocaleDateString() : "never"}. Each photo with a location gets its nearest place within about 50 km.`
              : "Not loaded yet. The worker downloads the list from download.geonames.org when it starts, so it needs internet access once. If this stays empty, check the worker log, then press Refresh."
          }
          tip={{
            does: "Downloads the GeoNames list of towns again and names photos by it.",
            affects: "City names in photo details, search, Places and memory titles. Photos are not changed.",
            default: "Loaded once, on the first worker start",
          }}
        >
          <form action={refreshPlaceNames}>
            <SubmitButton variant="outline">Refresh place names</SubmitButton>
          </form>
        </SettingRow>
      </Section>
    </AdminPage>
  )
}

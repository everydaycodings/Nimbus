import type { CitiesResponse, PhotoMetaRequest, PhotoMetaResponse } from "@nimbus/shared/api"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { router } from "expo-router"

import { useSnack } from "@/components/snackbar"

import { errorText } from "./api"
import { useApi } from "./files"

// Date, time zone, location or rating of my own photos (PATCH /photos/meta); true when it saved. The lists,
// details, Places and memories that show them are refreshed.
export function usePhotoMeta() {
  const api = useApi()
  const client = useQueryClient()
  const snack = useSnack()
  return async (ids: string[], req: Omit<PhotoMetaRequest, "ids">) => {
    try {
      const r = await api.patch<PhotoMetaResponse>("/photos/meta", { ids, ...req })
      if (!r.updated) throw new Error("Only your own photos can be changed.")
      await Promise.all(["photos", "item", "places", "memories"].map((k) => client.invalidateQueries({ queryKey: [api.id, k] })))
      return true
    } catch (e) {
      snack({ text: errorText(e), error: true })
      return false
    }
  }
}

// My photos by country, then city; the places list's source. Empty until the server has named places.
export function useCities(enabled: boolean) {
  const api = useApi()
  return useQuery({ enabled, queryKey: [api.id, "places", "cities"], queryFn: () => api.get<CitiesResponse>("/photos/places/cities"), select: (d) => d.countries })
}

// The location picker screen reads what it is for from here: photos can be hundreds, too many for route params.
let pick: { ids: string[]; start: { lat: number; lng: number } | null } | null = null
export const pickLocation = (ids: string[], start: { lat: number; lng: number } | null = null) => {
  pick = { ids, start }
  router.push("/pick-location")
}
export const pickSession = () => pick

"use client"

import { CaretDownIcon, ImageIcon } from "@phosphor-icons/react"
import Link from "next/link"
import { useEffect, useState } from "react"

import { getCities } from "@/app/(app)/photo-actions"
import { Thumb } from "@/components/thumb"
import type { CityPlaces } from "@nimbus/shared/api"
import { cn } from "@/lib/utils"

// My photos by country, then city, each city with its newest photo; a city opens its photos.
export function PlacesCities({ className }: { className?: string }) {
  const [countries, setCountries] = useState<CityPlaces[] | null>(null)
  const [open, setOpen] = useState<string | null>(null)
  useEffect(() => {
    getCities().then(
      (c) => (setCountries(c), setOpen(c[0]?.cc ?? null)),
      () => setCountries([])
    )
  }, [])
  // Nothing named yet (the place list loads in the background): the map stands alone.
  if (!countries?.length) return null
  return (
    <nav aria-label="Places by country" className={cn("flex flex-col gap-1 overflow-y-auto rounded-xl border bg-card p-1", className)}>
      {countries.map((c) => (
        <section key={c.cc}>
          <button
            type="button"
            aria-expanded={open === c.cc}
            onClick={() => setOpen(open === c.cc ? null : c.cc)}
            className="flex h-10 w-full items-center gap-2 rounded-lg px-3 text-left text-sm font-medium outline-none hover:bg-muted focus-visible:ring-[3px] focus-visible:ring-ring/50"
          >
            <span className="min-w-0 flex-1 truncate">{c.country}</span>
            <span className="text-xs text-muted-foreground tabular-nums">{c.count.toLocaleString()}</span>
            <CaretDownIcon className={cn("size-3.5 text-muted-foreground transition-transform motion-reduce:transition-none", open === c.cc && "rotate-180")} />
          </button>
          {open === c.cc && (
            <ul className="grid gap-0.5 pb-1">
              {c.cities.map((city) => (
                <li key={city.placeId}>
                  <Link
                    href={`/photos?place=${city.placeId}`}
                    className="flex items-center gap-3 rounded-lg px-2 py-1 outline-none hover:bg-muted focus-visible:ring-[3px] focus-visible:ring-ring/50"
                  >
                    <span className="relative size-10 shrink-0 overflow-hidden rounded-md bg-muted/40">
                      <Thumb
                        item={{ id: city.cover.id, version: city.cover.version, thumb: city.cover.thumb, name: "", mime: null } as never}
                        make={false}
                        className="absolute inset-0"
                      >
                        <ImageIcon weight="light" className="absolute inset-0 m-auto size-5 text-muted-foreground" />
                      </Thumb>
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm">{city.city}</span>
                      {city.admin1 && <span className="block truncate text-xs text-muted-foreground">{city.admin1}</span>}
                    </span>
                    <span className="text-xs text-muted-foreground tabular-nums">{city.count.toLocaleString()}</span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </section>
      ))}
    </nav>
  )
}

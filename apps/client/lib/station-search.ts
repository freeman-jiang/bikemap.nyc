import type { duckdbService } from "../services/duckdb-service"
import type { Station } from "./stores/stations-store"
import { filterTrips } from "./trip-filters"
import type { TripWithRoute } from "./trip-types"

const SEARCH_WINDOW_MS = 30 * 60 * 1000

export type StationQuery = { readonly station: Station, readonly timeMs: number }

export type StationSearch =
  | { status: "idle" }
  | { status: "loading", request: StationQuery }
  | { status: "ready", request: StationQuery, trips: TripWithRoute[] }
  | { status: "failed", request: StationQuery, error: Error }

export function updateStationSearch(current: StationSearch, next: StationSearch): StationSearch {
  if (next.status === "idle" || next.status === "loading") return next
  if (current.status !== "loading" || current.request !== next.request) return current
  return next
}

type StationSearchOptions = {
  query: StationQuery
  service: Pick<typeof duckdbService, "init" | "getTripsFromStation">
  dispatch: (next: StationSearch) => void
}

export async function searchStation({ query, service, dispatch }: StationSearchOptions) {
  // Each attempt needs its own identity, even when retrying the same station and time.
  const request = { ...query }
  dispatch({ status: "loading", request })
  try {
    await service.init()
    const trips = await service.getTripsFromStation({
      startStationName: request.station.name,
      datetime: new Date(request.timeMs),
      intervalMs: SEARCH_WINDOW_MS,
    })
    dispatch({ status: "ready", request, trips: filterTrips(trips) })
  } catch (cause) {
    const error = cause instanceof Error ? cause : new Error("Could not load rides", { cause })
    dispatch({ status: "failed", request, error })
  }
}

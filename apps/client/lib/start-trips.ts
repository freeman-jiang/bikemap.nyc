import { DEFAULT_ANIMATION_START_DATE, NUM_START_BATCHES, SIM_BATCH_SIZE_MS } from "@/lib/config";
import type { TripWithRoute } from "@/lib/trip-types";

// Start files: the first batches of the default start date, one static JSON file per batch.
// With them, bikes move before DuckDB has loaded. scripts/build-start-trips.ts writes them at each build.

// The path names the window, so that a page never reads a file of another start date or batch size
export const START_TRIPS_PATH = `/start-trips/${DEFAULT_ANIMATION_START_DATE.getTime()}-${SIM_BATCH_SIZE_MS}`;

export type StartTripsSource = {
  parquetUrl: string;
  etag: string;
};

export function getStartTripsPath(batchId: number): string {
  return `${START_TRIPS_PATH}/${batchId}.json`;
}

export function hasStartTrips(params: { realWindowStartMs: number; batchId: number }): boolean {
  const { realWindowStartMs, batchId } = params;
  return realWindowStartMs === DEFAULT_ANIMATION_START_DATE.getTime() && batchId < NUM_START_BATCHES;
}

export function parseStartTrips(json: string): TripWithRoute[] {
  const trips = JSON.parse(json) as Array<
    Omit<TripWithRoute, "startedAt" | "endedAt"> & { startedAt: string; endedAt: string }
  >;
  return trips.map((trip) => ({
    ...trip,
    startedAt: new Date(trip.startedAt),
    endedAt: new Date(trip.endedAt),
  }));
}

export async function fetchStartTrips(batchId: number): Promise<TripWithRoute[]> {
  const response = await fetch(getStartTripsPath(batchId));
  if (!response.ok) {
    throw new Error(`Start file of batch ${batchId} answered ${response.status}`);
  }
  return parseStartTrips(await response.text());
}

/**
 * Compare the parquet files behind the start files with the ones on the CDN now.
 */
export async function checkStartTrips(): Promise<void> {
  const response = await fetch(`${START_TRIPS_PATH}/sources.json`);
  if (!response.ok) throw new Error(`Sources of the start files answered ${response.status}`);
  const sources = (await response.json()) as StartTripsSource[];

  for (const { parquetUrl, etag } of sources) {
    const current = (await fetch(parquetUrl, { method: "HEAD" })).headers.get("etag");
    if (current !== etag) {
      throw new Error(`Start files are stale: ${parquetUrl} changed after the build. Purge it from the CDN cache, then rebuild the site.`);
    }
  }
}

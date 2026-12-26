import { SIM_BATCH_SIZE_MS, SIM_CHUNK_SIZE_MS } from "@/lib/config";
import type { TripWithRoute } from "@/lib/trip-types";

export type TripQueries = {
  getTripsInRange: (params: { from: Date; to: Date }) => Promise<TripWithRoute[]>;
  getTripsOverlap: (params: { chunkStart: Date; chunkEnd: Date }) => Promise<TripWithRoute[]>;
};

/**
 * Get all trips of a batch. Batch 0 also has the trips that are already in progress at the window start.
 */
export async function getBatchTrips(params: {
  queries: TripQueries;
  realWindowStartMs: number;
  batchId: number;
}): Promise<TripWithRoute[]> {
  const { queries, realWindowStartMs, batchId } = params;

  const realBatchStartMs = realWindowStartMs + batchId * SIM_BATCH_SIZE_MS;
  const range = {
    from: new Date(realBatchStartMs),
    to: new Date(realBatchStartMs + SIM_BATCH_SIZE_MS),
  };

  if (batchId !== 0) return queries.getTripsInRange(range);

  const [trips, overlapTrips] = await Promise.all([
    queries.getTripsInRange(range),
    queries.getTripsOverlap({
      chunkStart: new Date(realWindowStartMs),
      chunkEnd: new Date(realWindowStartMs + SIM_CHUNK_SIZE_MS),
    }),
  ]);

  // Merge and dedupe by id
  const tripMap = new Map<string, TripWithRoute>();
  for (const trip of overlapTrips) {
    tripMap.set(trip.id, trip);
  }
  for (const trip of trips) {
    tripMap.set(trip.id, trip);
  }

  console.log(
    `Batch 0: ${trips.length} starting + ${overlapTrips.length} overlap = ${tripMap.size} unique`
  );
  return Array.from(tripMap.values());
}

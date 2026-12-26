import { DATA_END_DATE, DATA_START_DATE } from "@/lib/config";
import type { TripWithRoute } from "@/lib/trip-types";

// The queries for trips on the map. The page runs them in DuckDB, and the build runs them for the start files.

const TRIPS_BASE_URL = "https://cdn.bikemap.nyc";

export function getParquetUrl(day: string): string {
  return `${TRIPS_BASE_URL}/parquets/${day}.parquet`;
}

/**
 * Get day key from a date (e.g., "2025-09-15")
 * Uses UTC to match parquet file naming convention
 */
function getDayKey(date: Date): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
}

// Valid data range boundaries (derived from config)
const DATA_START_DAY = getDayKey(DATA_START_DATE);
const DATA_END_DAY = getDayKey(DATA_END_DATE);

/**
 * Get the list of days that overlap with a date range
 * Uses UTC to match parquet file naming convention
 * Filters to only include days within the valid data range
 */
export function getDaysForRange(from: Date, to: Date): string[] {
  const days: string[] = [];
  const current = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()));
  const end = new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate()));

  while (current <= end) {
    days.push(getDayKey(current));
    current.setUTCDate(current.getUTCDate() + 1);
  }

  // Filter to valid data range (prevents loading non-existent parquet files)
  return days.filter((d) => d >= DATA_START_DAY && d <= DATA_END_DAY);
}

/**
 * Trips that START within a time range (for progressive batch loading)
 */
export function tripsInRangeQuery(params: { from: Date; to: Date }): { days: string[]; sql: string } {
  const { from, to } = params;
  const days = getDaysForRange(from, to);
  const files = days.map((d) => `'${d}.parquet'`).join(", ");
  return {
    days,
    sql: `
  SELECT
    id,
    startStationName,
    endStationName,
    startedAt,
    endedAt,
    bikeType,
    memberCasual,
    startLat,
    startLng,
    endLat,
    endLng,
    routeGeometry,
    routeDistance
  FROM read_parquet([${files}])
  WHERE startedAt >= epoch_ms(${from.getTime()})
    AND startedAt < epoch_ms(${to.getTime()})
  ORDER BY startedAt ASC
    `,
  };
}

/**
 * Trips that OVERLAP with a time window (started before end, ended after start)
 * Used for loading trips already in progress at animation start
 */
export function tripsOverlapQuery(params: { chunkStart: Date; chunkEnd: Date }): { days: string[]; sql: string } {
  const { chunkStart, chunkEnd } = params;
  // For overlap queries, we need files that could contain trips starting before chunkEnd
  // 90 min lookback covers 99.92% of trips (P99.9 is 85 min with speed filters applied)
  const lookbackStart = new Date(chunkStart.getTime() - 90 * 60 * 1000); // 90 min lookback
  const days = getDaysForRange(lookbackStart, chunkEnd);
  const files = days.map((d) => `'${d}.parquet'`).join(", ");
  return {
    days,
    sql: `
  SELECT
    id,
    startStationName,
    endStationName,
    startedAt,
    endedAt,
    bikeType,
    memberCasual,
    startLat,
    startLng,
    endLat,
    endLng,
    routeGeometry,
    routeDistance
  FROM read_parquet([${files}])
  WHERE startedAt < epoch_ms(${chunkEnd.getTime()})
    AND endedAt > epoch_ms(${chunkStart.getTime()})
  ORDER BY startedAt ASC
    `,
  };
}

/**
 * Transform DuckDB Arrow result to TripWithRoute[]
 */
export function transformResults(result: { toArray(): unknown[] }): TripWithRoute[] {
  const rows = result.toArray() as Array<{
    id: string;
    startStationName: string;
    endStationName: string;
    startedAt: bigint;
    endedAt: bigint;
    bikeType: string;
    memberCasual: string;
    startLat: number;
    startLng: number;
    endLat: number | null;
    endLng: number | null;
    routeGeometry: string | null;
    routeDistance: number | null;
  }>;

  return rows.map((row) => {
    // DuckDB WASM returns timestamps as BigInt milliseconds
    const startedAt = new Date(Number(row.startedAt));
    const endedAt = new Date(Number(row.endedAt));

    return {
      id: row.id,
      startStationName: row.startStationName,
      endStationName: row.endStationName,
      startedAt,
      endedAt,
      bikeType: row.bikeType,
      memberCasual: row.memberCasual,
      startLat: row.startLat,
      startLng: row.startLng,
      endLat: row.endLat,
      endLng: row.endLng,
      routeGeometry: row.routeGeometry,
      routeDistance: row.routeDistance,
    };
  });
}

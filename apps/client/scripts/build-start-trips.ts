// Writes the start files to public/start-trips (see lib/start-trips.ts).
// It runs the page's own queries in the page's DuckDB, on the parquet files of the CDN.
//
// Usage: bun scripts/build-start-trips.ts
import { DEFAULT_ANIMATION_START_DATE, NUM_START_BATCHES } from "@/lib/config";
import {
  getStartTripsPath,
  parseStartTrips,
  START_TRIPS_PATH,
  type StartTripsSource,
} from "@/lib/start-trips";
import { getBatchTrips, type TripQueries } from "@/lib/trip-batches";
import { getParquetUrl, transformResults, tripsInRangeQuery, tripsOverlapQuery } from "@/lib/trip-queries";
import type { TripWithRoute } from "@/lib/trip-types";
import { createDuckDB, NODE_RUNTIME, VoidLogger } from "@duckdb/duckdb-wasm/blocking";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

const publicDir = path.join(import.meta.dirname, "../public");
const duckdbDist = path.dirname(
  createRequire(import.meta.url).resolve("@duckdb/duckdb-wasm/dist/duckdb-eh.wasm")
);

const db = await createDuckDB(
  {
    mvp: { mainModule: path.join(duckdbDist, "duckdb-mvp.wasm"), mainWorker: "" },
    eh: { mainModule: path.join(duckdbDist, "duckdb-eh.wasm"), mainWorker: "" },
  },
  new VoidLogger(),
  NODE_RUNTIME
);
await db.instantiate(() => {});
db.open({ path: ":memory:" });
const conn = db.connect();

const sources = new Map<string, Promise<StartTripsSource>>();

async function loadDay(day: string): Promise<StartTripsSource> {
  const parquetUrl = getParquetUrl(day);
  const response = await fetch(parquetUrl);
  const etag = response.headers.get("etag");
  if (!response.ok || !etag) throw new Error(`${parquetUrl} answered ${response.status}, etag ${etag}`);
  db.registerFileBuffer(`${day}.parquet`, new Uint8Array(await response.arrayBuffer()));
  return { parquetUrl, etag };
}

async function query(params: { days: string[]; sql: string }): Promise<TripWithRoute[]> {
  for (const day of params.days) {
    // The queries of batch 0 run together and share the file
    const source = sources.get(day) ?? loadDay(day);
    sources.set(day, source);
    await source;
  }
  return transformResults(conn.query(params.sql));
}

const queries: TripQueries = {
  getTripsInRange: (params) => query(tripsInRangeQuery(params)),
  getTripsOverlap: (params) => query(tripsOverlapQuery(params)),
};

await mkdir(path.join(publicDir, START_TRIPS_PATH), { recursive: true });

for (let batchId = 0; batchId < NUM_START_BATCHES; batchId++) {
  const trips = await getBatchTrips({
    queries,
    realWindowStartMs: DEFAULT_ANIMATION_START_DATE.getTime(),
    batchId,
  });
  if (trips.length === 0) throw new Error(`Batch ${batchId} has no trips`);

  const json = JSON.stringify(trips);
  if (!isDeepStrictEqual(parseStartTrips(json), trips)) {
    throw new Error(`Batch ${batchId} does not survive JSON`);
  }
  await writeFile(path.join(publicDir, getStartTripsPath(batchId)), json);
  console.log(`Start file ${batchId}: ${trips.length} trips, ${(json.length / 1024).toFixed(0)} KB`);
}
await writeFile(
  path.join(publicDir, START_TRIPS_PATH, "sources.json"),
  JSON.stringify(await Promise.all(sources.values()))
);

conn.close();

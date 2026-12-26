import {
  getDaysForRange,
  getParquetUrl,
  transformResults,
  tripsInRangeQuery,
  tripsOverlapQuery,
} from "@/lib/trip-queries";
import type { TripWithRoute } from "@/lib/trip-types";
import * as duckdb from "@duckdb/duckdb-wasm";

/**
 * DuckDB WASM service for querying Parquet files from GCS.
 * Uses an internal worker for non-blocking queries.
 */
class DuckDBService {
  private db: duckdb.AsyncDuckDB | null = null;
  private conn: duckdb.AsyncDuckDBConnection | null = null;
  private initPromise: Promise<void> | null = null;

  async init(): Promise<void> {
    if (this.initPromise) return this.initPromise;

    this.initPromise = this._initialize().catch((error: unknown) => {
      // DuckDB starts while bikes already move, so a later batch must be able to try again
      this.terminate();
      throw error;
    });
    return this.initPromise;
  }

  private async _initialize(): Promise<void> {
    const startTime = Date.now();

    // Use jsdelivr CDN bundles
    const JSDELIVR_BUNDLES = duckdb.getJsDelivrBundles();
    const bundle = await duckdb.selectBundle(JSDELIVR_BUNDLES);

    const workerUrl = URL.createObjectURL(
      new Blob([`importScripts("${bundle.mainWorker}");`], {
        type: "text/javascript",
      })
    );

    const worker = new Worker(workerUrl);
    const noopLogger: duckdb.Logger = { log: () => {} };
    this.db = new duckdb.AsyncDuckDB(noopLogger, worker);

    // AsyncDuckDB never settles its promises when the worker script fails to load
    const workerFailed = new Promise<never>((_, reject) => {
      worker.addEventListener("error", () => reject(new Error("The DuckDB worker failed to load")));
    });

    await Promise.race([this.db.instantiate(bundle.mainModule, bundle.pthreadWorker), workerFailed]);
    URL.revokeObjectURL(workerUrl);

    // Configure for partial HTTP reads (range requests)
    await this.db.open({
      path: ":memory:",
      filesystem: {
        allowFullHTTPReads: true,
        reliableHeadRequests: true
      },
    });

    this.conn = await this.db.connect();

    console.log(`[DuckDB] Initialized in ${Date.now() - startTime}ms`);
  }

  private ensureInitialized(): { conn: duckdb.AsyncDuckDBConnection; db: duckdb.AsyncDuckDB } {
    if (!this.conn || !this.db) {
      throw new Error("DuckDB not initialized. Call init() first.");
    }
    return { conn: this.conn, db: this.db };
  }

  /**
   * Register daily parquet files for a date range
   */
  private async registerDailyFiles(days: string[]): Promise<void> {
    const { db } = this.ensureInitialized();
    for (const day of days) {
      const filename = `${day}.parquet`;
      await db.registerFileURL(filename, getParquetUrl(day), duckdb.DuckDBDataProtocol.HTTP, false);
    }
  }

  /**
   * Get trips that START within a time range (for progressive batch loading)
   */
  async getTripsInRange(params: { from: Date; to: Date }): Promise<TripWithRoute[]> {
    const { conn } = this.ensureInitialized();
    const { from, to } = params;

    const { days, sql } = tripsInRangeQuery(params);
    await this.registerDailyFiles(days);

    console.log(`[DuckDB] getTripsInRange: ${from.toISOString()} to ${to.toISOString()} (files: ${days.length} days)`);
    const startTime = Date.now();

    const result = await conn.query(sql);

    const trips = transformResults(result);
    console.log(`[DuckDB] getTripsInRange completed in ${Date.now() - startTime}ms, ${trips.length} trips`);
    return trips;
  }

  /**
   * Get trips that OVERLAP with a time window (started before end, ended after start)
   * Used for loading trips already in progress at animation start
   */
  async getTripsOverlap(params: { chunkStart: Date; chunkEnd: Date }): Promise<TripWithRoute[]> {
    const { conn } = this.ensureInitialized();
    const { chunkStart, chunkEnd } = params;

    const { days, sql } = tripsOverlapQuery(params);
    await this.registerDailyFiles(days);

    console.log(`[DuckDB] getTripsOverlap: ${chunkStart.toISOString()} to ${chunkEnd.toISOString()} (files: ${days.length} days)`);
    const startTime = Date.now();

    const result = await conn.query(sql);

    const trips = transformResults(result);
    console.log(`[DuckDB] getTripsOverlap completed in ${Date.now() - startTime}ms, ${trips.length} trips`);
    return trips;
  }

  /**
   * Get trips from a specific station within a time window (for search)
   * Now queries by station NAME since parquet is keyed by name
   */
  async getTripsFromStation(params: {
    startStationName: string;
    datetime: Date;
    intervalMs: number;
  }): Promise<TripWithRoute[]> {
    const { conn } = this.ensureInitialized();
    const { startStationName, datetime, intervalMs } = params;

    const windowStart = new Date(datetime.getTime() - intervalMs);
    const windowEnd = new Date(datetime.getTime() + intervalMs);

    const days = getDaysForRange(windowStart, windowEnd);
    await this.registerDailyFiles(days);

    const files = days.map((d) => `'${d}.parquet'`).join(", ");

    // Escape single quotes in station name
    const escapedName = startStationName.replace(/'/g, "''");

    const result = await conn.query(`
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
      WHERE startStationName = '${escapedName}'
        AND startedAt >= epoch_ms(${windowStart.getTime()})
        AND startedAt <= epoch_ms(${windowEnd.getTime()})
      ORDER BY startedAt ASC
    `);

    return transformResults(result);
  }

  terminate(): void {
    this.conn?.close();
    this.db?.terminate();
    this.conn = null;
    this.db = null;
    this.initPromise = null;
  }
}

// Singleton instance
export const duckdbService = new DuckDBService();

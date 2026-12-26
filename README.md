# bikemap.nyc

[bikemap.nyc](https://bikemap.nyc) is a visualization of the entire history of [Citi Bike](https://citibikenyc.com), the largest bike-sharing system in the US.

https://github.com/user-attachments/assets/814a0366-c5a2-4410-9998-dfa13f8e5475

Each moving arrow represents a real bike ride, based on anonymized [historical system data](https://citibikenyc.com/system-data) published by Lyft.

## Features
- GPU-accelerated rendering of thousands of concurrent rides
- Natural language date parsing to jump to any moment in history
- Search for individual rides by date and station name
- Full keyboard controls for playback and navigation
- Coverage of more than 291.2 million trips from 2013 to 2025 (0.7% data loss)

## How it works 

There is no backend. The client uses [DuckDB WASM](https://duckdb.org/docs/api/wasm/overview.html) to query parquet files using SQL directly from a CDN, downloading only the rows it needs via HTTP range requests.

### 1) Data processing pipeline

The raw system data spans 12 years and has significant inconsistencies, making it difficult to use directly. The processing pipeline cleans and normalizes the data into optimized parquet files.

1. **Station clustering**: Creates a list of all unique station names and their coordinates.
2. **Route generation**: Queries [OSRM](https://project-osrm.org/) for bike routes between all station pairs. Geometries are cached per pair and stored as polyline6 in an intermediate SQLite database.
3. **Parquet export**: Generates a parquet file for each day by joining each trip with its corresponding route geometry.

### 2) Client application

This is what you see when you visit [bikemap.nyc](https://bikemap.nyc).

- **Data loading**: DuckDB WASM queries parquet files from the CDN using HTTP range requests. Trips load in 30-minute batches with lookahead prefetching.
- **First load**: The build runs the same queries for the first batches of the default start date and writes them as static files (`apps/client/scripts/build-start-trips.ts`). So bikes move before DuckDB has loaded. If the parquet files of that day change, purge them from the CDN cache and then rebuild the site. Until then, the page reports stale start files in the browser console.
- **Processing**: A Web Worker decodes the polyline6 geometry and pre-computes timestamps with easing so that bikes slow down at station endpoints.
- **Rendering**: Heavy lifting is done with deck.gl layers on top of Mapbox.
- **Search**: Natural language date parsing via chrono-node lets you jump to any point in time or find a specific ride by querying the parquets directly.


## Quickstart

**1. Set up environment variables**

Create a `.env` file in `apps/client` and add your Mapbox token:

```sh
NEXT_PUBLIC_MAPBOX_TOKEN=pk.xxx  # Get one at https://mapbox.com
```

**2. Install dependencies and run**

```sh
bun install
bun dev
```

**Note:** The client queries parquet files from the official hosted CDN by default. You don't need to run the processing pipeline unless you want to regenerate the data. See the [processing README](packages/processing/README.md) for how to run the pipeline.

## Deployment

`bun run build` writes static files to `apps/client/out`. The Cloudflare Worker `bikemap-web` serves them (`apps/client/wrangler.jsonc`). A push to `main` goes live: Cloudflare runs `bun run deploy` in `apps/client`, which builds and uploads them. The public Mapbox token comes from the build variable `NEXT_PUBLIC_MAPBOX_TOKEN` and works only on the page's real address, so the map stays empty on `bikemap-web.freemanjiang.workers.dev`.

To go back, put an older version of `bikemap-web` live again with `wrangler rollback <version> --name bikemap-web`. Vercel does not serve the site any more, and it builds nothing (`apps/client/vercel.json`).

## Why

I built this project because I think it is cool and beautiful :)

I hope to keep this project running indefinitely, but I'm paying for Mapbox and hosting costs out of pocket. If you'd like to support me, please consider [buying me a coffee](https://buymeacoffee.com/freemanjiang)!

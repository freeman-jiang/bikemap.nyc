import type { SearchStep } from "./stores/search-store";

export type PendingPlayback = "play" | "resume" | null;

/** Keep the same intent while moving between the station and results views. */
export function stationPlayback({ step, running, pending }: {
  step: SearchStep;
  running: boolean;
  pending: PendingPlayback;
}): { action: PendingPlayback | "pause"; pending: PendingPlayback } {
  if (step === "datetime") return { action: running ? null : pending, pending: null };
  if (running) return { action: "pause", pending: "resume" };
  return { action: null, pending };
}

/** Playback starts without the map after this time. */
export const MAP_WAIT_MS = 8000;
/** Tiles hang when none arrives for this time. */
export const TILE_STALL_MS = 3000;

/** Mapbox adds the source fields to its error events too, but its types leave them out. */
export type TileEvent = {
  sourceId?: string;
  sourceDataType?: "metadata" | "content" | "visibility" | "error";
  tile?: object;
};

/** The part of a Mapbox map that the wait uses */
export interface TileMap {
  on(type: "render" | "sourcedata" | "sourcedataloading" | "error", listener: (event: TileEvent) => void): void;
  off(type: "render" | "sourcedata" | "sourcedataloading" | "error", listener: (event: TileEvent) => void): void;
  loaded(): boolean;
  areTilesLoaded(): boolean;
  isSourceLoaded(id: string): boolean;
  getSource(id: string): object | undefined;
  triggerRepaint(): void;
  getRenderWorldCopies(): boolean;
  setRenderWorldCopies(renderWorldCopies: boolean): void;
}

/**
 * Waits once for a map frame that shows all visible tiles. `ready` resolves at that frame, or at the deadline.
 * After that it stays resolved, so later map moves and trip loads never wait.
 */
export function createFirstMapFrame() {
  let isReady = false;
  let resolveReady = () => {};
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });

  function finish() {
    isReady = true;
    resolveReady();
  }

  /** Starts the deadline. Returns its cleanup. */
  function start(): () => void {
    if (isReady) return () => {};
    const timer = setTimeout(() => {
      if (isReady) return;
      console.warn(`The map did not load in ${MAP_WAIT_MS} ms. Playback starts without it.`);
      finish();
    }, MAP_WAIT_MS);
    return () => clearTimeout(timer);
  }

  /** Watches the tiles of a map, and reloads the sources of failed or hanging tiles once. Returns its cleanup. */
  function watch(map: TileMap): () => void {
    if (isReady) return () => {};
    const sources = new Set<string>();
    const failed = new Set<string>();
    const reloading = new Set<string>();
    let hasRetried = false;
    let stallTimer: ReturnType<typeof setTimeout> | undefined;

    function stop() {
      clearTimeout(stallTimer);
      map.off("render", onRender);
      map.off("sourcedata", onSourceData);
      map.off("sourcedataloading", onSourceLoading);
      map.off("error", onError);
    }

    function restartStallTimer() {
      clearTimeout(stallTimer);
      if (!hasRetried) stallTimer = setTimeout(onStall, TILE_STALL_MS);
    }

    function retry(ids: Set<string>) {
      hasRetried = true;
      clearTimeout(stallTimer);
      for (const id of ids) {
        const source = map.getSource(id);
        if (source && "reload" in source && typeof source.reload === "function") {
          reloading.add(id);
          source.reload();
        }
      }
      map.triggerRepaint();
    }

    function onStall() {
      const hanging = [...sources].filter((id) => !map.isSourceLoaded(id));
      const ids = new Set([...failed, ...hanging]);
      if (ids.size > 0) retry(ids);
      else restartStallTimer();
    }

    // Mapbox fires this after it paints
    function onRender() {
      // Until a reloading source answers, the map still counts its old tiles
      if (isReady || reloading.size > 0 || !map.loaded() || !map.areTilesLoaded()) return;
      // areTilesLoaded() is also true for failed tiles
      if (failed.size > 0 && !hasRetried) {
        retry(failed);
        return;
      }
      stop();
      finish();
    }

    function onSourceLoading({ sourceId }: TileEvent) {
      if (sourceId) sources.add(sourceId);
      restartStallTimer();
    }

    function onSourceData(event: TileEvent) {
      if (event.sourceDataType === "error") {
        onError(event);
        return;
      }
      if (event.sourceDataType === "visibility") return;
      // A source sends "content" when it has answered
      if (event.sourceDataType === "content" && event.sourceId) reloading.delete(event.sourceId);
      restartStallTimer();
    }

    function onError({ sourceId, tile }: TileEvent) {
      if (!sourceId) return;
      if (!hasRetried) {
        failed.add(sourceId);
        restartStallTimer();
      } else if (!tile && reloading.delete(sourceId)) {
        // The reload failed, and Mapbox clears the tiles anyway. This setter makes it request them again.
        map.setRenderWorldCopies(map.getRenderWorldCopies());
      }
      // Mapbox draws no frame after an error
      map.triggerRepaint();
    }

    map.on("render", onRender);
    map.on("sourcedata", onSourceData);
    map.on("sourcedataloading", onSourceLoading);
    map.on("error", onError);
    // Do not start another retry after the deadline.
    void ready.then(stop);
    restartStallTimer();
    // A reused map can be idle already
    map.triggerRepaint();
    return stop;
  }

  return { ready, start, watch };
}

/**
 * Loads trips, and starts playback when the map is ready too. The trips stay out of the map until then, because
 * their first draw takes the GPU from the tiles. A load that is not current any more changes nothing.
 */
export async function loadThenPlay<Trips>({ loadTrips, mapReady, isCurrent, onReady, onError }: {
  loadTrips: () => Promise<Trips>;
  mapReady: Promise<void>;
  isCurrent: () => boolean;
  onReady: (trips: Trips) => void;
  onError: (message: string) => void;
}): Promise<void> {
  try {
    const trips = await loadTrips();
    await mapReady;
    if (isCurrent()) onReady(trips);
  } catch (error) {
    if (isCurrent()) onError(error instanceof Error ? error.message : "Failed to load trips");
  }
}

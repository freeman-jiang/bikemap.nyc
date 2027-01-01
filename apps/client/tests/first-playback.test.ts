import { afterEach, beforeEach, expect, jest, test } from "bun:test"
import { createFirstMapFrame, loadThenPlay, MAP_WAIT_MS, stationPlayback, TILE_STALL_MS, type PendingPlayback, type TileEvent, type TileMap } from "../lib/first-playback"

for (const steps of [["station"], ["results"], ["station", "results"], ["results", "station"]] as const) {
  test(`map ready during ${steps.join(" then ")} starts once on close`, () => {
    let pending: PendingPlayback = "play"
    for (const step of steps) {
      const next = stationPlayback({ step, running: false, pending })
      expect(next).toEqual({ action: null, pending: "play" })
      pending = next.pending
    }
    expect(stationPlayback({ step: "datetime", running: false, pending })).toEqual({ action: "play", pending: null })
    expect(stationPlayback({ step: "datetime", running: true, pending: null })).toEqual({ action: null, pending: null })
  })
}

test("station search resumes only the same running animation", () => {
  const entering = stationPlayback({ step: "station", running: true, pending: null })
  expect(entering).toEqual({ action: "pause", pending: "resume" })
  const results = stationPlayback({ step: "results", running: false, pending: entering.pending })
  expect(results.action).toBeNull()
  expect(stationPlayback({ step: "datetime", running: false, pending: results.pending })).toEqual({ action: "resume", pending: null })
  // A ride selection discards the previous intent before the next trips arrive.
  expect(stationPlayback({ step: "datetime", running: false, pending: null })).toEqual({ action: null, pending: null })
})

type Tile = "loading" | "loaded" | "errored"
type EventType = "render" | "sourcedata" | "sourcedataloading" | "error"

// Acts like mapbox-gl 3.16: an errored tile counts as loaded, a source error makes isSourceLoaded() true for good,
// and reload() keeps the old tiles until the source answers, then clears them.
function fakeMap({ tiles }: { tiles: Tile[] }) {
  const listeners = new Map<EventType, Set<(event: TileEvent) => void>>()
  let current = tiles
  let sourceErrored = false
  let frameRequested = false
  let sourcesDirty = false
  let reloads = 0
  let redraws = 0

  function fire(type: EventType, event: TileEvent = {}) {
    for (const listener of Array.from(listeners.get(type) ?? [])) listener(event)
  }
  const isSourceLoaded = () => sourceErrored || current.every((tile) => tile !== "loading")
  const map: TileMap = {
    on(type: EventType, listener: (event: TileEvent) => void) {
      listeners.set(type, (listeners.get(type) ?? new Set()).add(listener))
    },
    off(type: EventType, listener: (event: TileEvent) => void) {
      listeners.get(type)?.delete(listener)
    },
    loaded: () => !sourcesDirty && isSourceLoaded(),
    areTilesLoaded: () => current.every((tile) => tile !== "loading"),
    isSourceLoaded,
    getSource: () => ({ reload: () => { reloads++ } }),
    triggerRepaint: () => { frameRequested = true },
    getRenderWorldCopies: () => true,
    setRenderWorldCopies: () => { redraws++ },
  }

  return {
    map,
    request: () => fire("sourcedataloading", { sourceId: "composite" }),
    setTile({ index, tile }: { index: number, tile: Exclude<Tile, "loading"> }) {
      current = current.with(index, tile)
      if (tile === "loaded") {
        sourcesDirty = true
        fire("sourcedata", { sourceId: "composite", tile: {} })
      } else {
        sourceErrored = true
        fire("error", { sourceId: "composite", tile: {} })
      }
    },
    /** The source answers a reload. It clears the old tiles and requests new ones. */
    answerReload(next: Tile[]) {
      sourcesDirty = true
      fire("sourcedata", { sourceId: "composite", sourceDataType: "metadata" })
      fire("sourcedata", { sourceId: "composite", sourceDataType: "content" })
      current = next
    },
    failReload() {
      current = []
      fire("error", { sourceId: "composite" })
    },
    missingTile: () => fire("sourcedata", { sourceId: "composite", sourceDataType: "error", tile: {} }),
    draw() {
      sourcesDirty = false
      frameRequested = false
      fire("render")
    },
    isFrameRequested: () => frameRequested,
    reloads: () => reloads,
    redraws: () => redraws,
    listenerCount: () => [...listeners.values()].reduce((count, set) => count + set.size, 0),
  }
}

async function flush() {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

/** The page: a map wait for the life of the component, and trip loads that a config change replaces. */
function page({ tiles }: { tiles: Tile[] }) {
  const fake = fakeMap({ tiles })
  const firstFrame = createFirstMapFrame()
  const stopTimer = firstFrame.start()
  const stopWatch = firstFrame.watch(fake.map)
  fake.request()
  const log: string[] = []
  let active = 0

  function load(name: string) {
    const id = ++active
    const trips = Promise.withResolvers<string>()
    void loadThenPlay({
      loadTrips: () => trips.promise,
      mapReady: firstFrame.ready,
      isCurrent: () => id === active,
      onReady: (loaded) => log.push(`draw and play ${loaded}`),
      onError: (message) => log.push(`error ${message}`),
    })
    return {
      async finish() { trips.resolve(name); await flush() },
      async fail() { trips.reject(new Error(name)); await flush() },
    }
  }
  return {
    fake, log, load, firstFrame,
    unmount: () => { active++; stopWatch(); stopTimer() },
  }
}

async function advance(ms: number) {
  jest.advanceTimersByTime(ms)
  await flush()
}

const warn = console.warn
beforeEach(() => {
  jest.useFakeTimers()
  console.warn = () => {}
})
afterEach(() => {
  jest.useRealTimers()
  console.warn = warn
})

test("delayed tiles hold the trips and playback until a frame draws them", async () => {
  const { fake, log, load } = page({ tiles: ["loading", "loading"] })
  await load("a").finish()
  expect(log).toEqual([])

  fake.setTile({ index: 0, tile: "loaded" })
  fake.draw()
  await flush()
  expect(log).toEqual([])

  fake.setTile({ index: 1, tile: "loaded" })
  await flush()
  expect(log).toEqual([])
  fake.draw()
  await flush()
  expect(log).toEqual(["draw and play a"])
  expect(fake.reloads()).toBe(0)
  expect(fake.listenerCount()).toBe(0)
})

test("a failed tile reloads its source once, after the other tiles settle", async () => {
  const { fake, log, load } = page({ tiles: ["loading", "loading"] })
  await load("a").finish()
  fake.setTile({ index: 0, tile: "errored" })
  expect(fake.isFrameRequested()).toBe(true)
  fake.draw()
  expect(fake.reloads()).toBe(0)
  fake.setTile({ index: 1, tile: "loaded" })
  fake.draw()
  expect(fake.reloads()).toBe(1)

  // The old tiles still count as loaded here
  fake.draw()
  await flush()
  expect(log).toEqual([])

  fake.answerReload(["loading", "loading"])
  fake.draw()
  await flush()
  expect(log).toEqual([])
  fake.setTile({ index: 0, tile: "loaded" })
  fake.setTile({ index: 1, tile: "loaded" })
  fake.draw()
  await flush()
  expect(log).toEqual(["draw and play a"])
  expect(fake.reloads()).toBe(1)
})

test("a tile that fails again does not reload again or hold playback", async () => {
  const { fake, log, load } = page({ tiles: ["loading"] })
  await load("a").finish()
  fake.setTile({ index: 0, tile: "errored" })
  fake.draw()
  fake.answerReload(["loading"])
  fake.draw()
  await flush()
  expect(log).toEqual([])
  fake.setTile({ index: 0, tile: "errored" })
  fake.draw()
  await flush()
  expect(log).toEqual(["draw and play a"])
  expect(fake.reloads()).toBe(1)
})

test("a sourcedata error also reloads the source", async () => {
  const { fake, log, load } = page({ tiles: ["loaded"] })
  await load("a").finish()
  fake.missingTile()
  fake.draw()
  await flush()
  expect(fake.reloads()).toBe(1)
  expect(log).toEqual([])
})

test("a failed reload asks the map for its cleared tiles again", async () => {
  const { fake, log, load } = page({ tiles: ["errored"] })
  await load("a").finish()
  fake.setTile({ index: 0, tile: "errored" })
  fake.draw()
  expect(fake.redraws()).toBe(0)
  fake.failReload()
  expect(fake.redraws()).toBe(1)
  fake.draw()
  await flush()
  expect(log).toEqual(["draw and play a"])
})

test("a hanging tile reloads once, and the deadline releases playback", async () => {
  const { fake, log, load } = page({ tiles: ["loading"] })
  await load("a").finish()
  await advance(TILE_STALL_MS - 1)
  expect(fake.reloads()).toBe(0)
  await advance(1)
  expect(fake.reloads()).toBe(1)
  fake.answerReload(["loading"])
  fake.draw()
  await advance(MAP_WAIT_MS - TILE_STALL_MS - 1)
  expect(log).toEqual([])
  await advance(1)
  expect(log).toEqual(["draw and play a"])
  expect(fake.reloads()).toBe(1)
  expect(fake.listenerCount()).toBe(0)
})

test("slow tiles that keep arriving are not reloaded", async () => {
  const { fake, log, load } = page({ tiles: ["loading", "loading", "loading"] })
  await load("a").finish()
  for (const index of [0, 1, 2]) {
    await advance(TILE_STALL_MS - 500)
    fake.setTile({ index, tile: "loaded" })
    fake.draw()
  }
  await flush()
  expect(fake.reloads()).toBe(0)
  expect(log).toEqual(["draw and play a"])
})

test("tiles that the map requests late get the full time before a reload", async () => {
  const { fake } = page({ tiles: ["loading"] })
  await advance(TILE_STALL_MS - 1)
  fake.request()
  await advance(TILE_STALL_MS - 1)
  expect(fake.reloads()).toBe(0)
  await advance(1)
  expect(fake.reloads()).toBe(1)
})

test("the deadline holds also when the map never arrives", async () => {
  const firstFrame = createFirstMapFrame()
  firstFrame.start()
  let ready = false
  void firstFrame.ready.then(() => { ready = true })
  await advance(MAP_WAIT_MS - 1)
  expect(ready).toBe(false)
  await advance(1)
  expect(ready).toBe(true)
})

test("the map deadline never bypasses trips or their errors", async () => {
  const { log, load } = page({ tiles: ["loading"] })
  const first = load("a")
  await advance(MAP_WAIT_MS)
  expect(log).toEqual([])
  await first.fail()
  expect(log).toEqual(["error a"])
})

test("a trip error shows at once, without the map", async () => {
  const { log, load } = page({ tiles: ["loading"] })
  await load("a").fail()
  expect(log).toEqual(["error a"])
})

test("a config change during the wait plays only the new trips", async () => {
  const { fake, log, load } = page({ tiles: ["loading"] })
  const first = load("a")
  await first.finish()
  const second = load("b")
  fake.setTile({ index: 0, tile: "loaded" })
  fake.draw()
  await flush()
  expect(log).toEqual([])
  await second.finish()
  expect(log).toEqual(["draw and play b"])
})

test("replaced loads change nothing when they finish or fail late", async () => {
  const { log, load } = page({ tiles: ["loaded"] })
  const first = load("a")
  const second = load("b")
  load("c")
  await first.finish()
  await second.fail()
  expect(log).toEqual([])
})

test("later loads do not wait for tiles", async () => {
  const { fake, log, load } = page({ tiles: ["loaded"] })
  await load("a").finish()
  fake.draw()
  await flush()
  fake.request()
  await load("b").finish()
  expect(log).toEqual(["draw and play a", "draw and play b"])
})

test("unmount stops the timers and listeners", async () => {
  const { fake, log, load, unmount } = page({ tiles: ["loading"] })
  await load("a").finish()
  unmount()
  await advance(MAP_WAIT_MS * 2)
  expect(fake.reloads()).toBe(0)
  expect(fake.listenerCount()).toBe(0)
  expect(log).toEqual([])
})

test("a strict mode remount keeps the wait working", async () => {
  const fake = fakeMap({ tiles: ["loaded"] })
  const firstFrame = createFirstMapFrame()
  let ready = false
  void firstFrame.ready.then(() => { ready = true })
  firstFrame.start()()
  firstFrame.watch(fake.map)()
  firstFrame.start()
  firstFrame.watch(fake.map)
  // A reused map can be idle already, so the wait asks for a frame
  expect(fake.isFrameRequested()).toBe(true)
  fake.draw()
  await flush()
  expect(ready).toBe(true)
})

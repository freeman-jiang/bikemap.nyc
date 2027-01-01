import { expect, test } from "bun:test"
import { searchStation, updateStationSearch, type StationQuery, type StationSearch } from "../lib/station-search"
import type { TripWithRoute } from "../lib/trip-types"

const timeMs = Date.UTC(2020, 0, 1)
const query = (name: string): StationQuery => ({
  station: { name, aliases: [], latitude: 0, longitude: 0, neighborhood: "Area", borough: "City" },
  timeMs,
})

function ride({ id, startStationName }: { id: string, startStationName: string }): TripWithRoute {
  return {
    id, startStationName, endStationName: "Destination",
    startedAt: new Date(timeMs), endedAt: new Date(timeMs + 300_000),
    bikeType: "classic_bike", memberCasual: "member",
    startLat: 0, startLng: 0, endLat: 0, endLng: 1,
    routeGeometry: "route", routeDistance: 1000,
  }
}

const outcomes = ["rides", "empty", "failure"] as const
type Outcome = typeof outcomes[number]

function simulation() {
  let state: StationSearch = { status: "idle" }
  function dispatch(next: StationSearch) {
    state = updateStationSearch(state, next)
  }

  function start({ request, id }: { request: StationQuery, id: string }) {
    const reply = Promise.withResolvers<TripWithRoute[]>()
    const calls: { startStationName: string, datetime: Date, intervalMs: number }[] = []
    const done = searchStation({
      query: request,
      dispatch,
      service: {
        init: async () => {},
        getTripsFromStation(params) {
          calls.push(params)
          return reply.promise
        },
      },
    })
    async function finish(outcome: Outcome) {
      const valid = ride({ id, startStationName: request.station.name })
      if (outcome === "failure") reply.reject(new Error("Read failed"))
      else if (outcome === "empty") reply.resolve([])
      else reply.resolve([valid, { ...valid, id: "no-route", routeGeometry: null }])
      await done
      expect(calls).toEqual([{
        startStationName: request.station.name, datetime: new Date(request.timeMs), intervalMs: 1_800_000,
      }])
    }
    return finish
  }
  return { start, read: () => state, leave: () => dispatch({ status: "idle" }) }
}

function checkResult({ state, outcome }: { state: StationSearch, outcome: Outcome }) {
  expect(state).toMatchObject({
    status: outcome === "failure" ? "failed" : "ready",
    request: query("B"),
  })
  if (state.status === "ready") {
    expect(state.trips.map(trip => trip.id)).toEqual(outcome === "rides" ? ["B-id"] : [])
  } else {
    expect(state).not.toHaveProperty("trips")
  }
}

for (const outcome of outcomes) {
  test(`one station returns ${outcome}`, async () => {
    const sim = simulation()
    const finish = sim.start({ request: query("B"), id: "B-id" })
    await finish(outcome)
    checkResult({ state: sim.read(), outcome })
  })
}

// Back and Escape both leave results. Also exercise repeated picks with identical input.
for (const previous of ["A", "B"]) {
  for (const old of outcomes) {
    for (const current of outcomes) {
      for (const first of ["previous", "current"]) {
        test(`${previous} (${old}) then B (${current}), ${first} settles first`, async () => {
          const sim = simulation()
          const finishOld = sim.start({ request: query(previous), id: "old-id" })
          sim.leave()
          const finishCurrent = sim.start({ request: query("B"), id: "B-id" })
          const loading = sim.read()
          expect(loading).toMatchObject({ status: "loading", request: query("B") })
          if (first === "previous") {
            await finishOld(old)
            expect(sim.read()).toBe(loading)
            await finishCurrent(current)
          } else {
            await finishCurrent(current)
            const result = sim.read()
            await finishOld(old)
            expect(sim.read()).toBe(result)
          }
          checkResult({ state: sim.read(), outcome: current })
        })
      }
    }
  }
}

for (const late of outcomes) {
  test(`closing discards a late ${late} reply`, async () => {
    const sim = simulation()
    const finish = sim.start({ request: query("A"), id: "old-id" })
    sim.leave()
    await finish(late)
    expect(sim.read()).toEqual({ status: "idle" })
  })

  test(`a late ${late} reply cannot finish a retry`, async () => {
    const sim = simulation()
    const finishOld = sim.start({ request: query("A"), id: "old-id" })
    sim.leave()
    const finishCurrent = sim.start({ request: query("B"), id: "B-id" })
    await finishCurrent("failure")
    const failure = sim.read()
    if (failure.status !== "failed") throw new Error("Expected a retryable failure")
    expect(failure.request).toEqual(query("B"))
    const finishRetry = sim.start({ request: failure.request, id: "B-id" })
    const retry = sim.read()
    expect(retry).toMatchObject({ status: "loading", request: query("B") })
    if (retry.status === "loading") expect(retry.request).not.toBe(failure.request)
    await finishOld(late)
    expect(sim.read()).toBe(retry)
    await finishRetry("rides")
    checkResult({ state: sim.read(), outcome: "rides" })
  })
}

test("an initialization failure leaves the original search available for retry", async () => {
  let state: StationSearch = { status: "idle" }
  let reads = 0
  await searchStation({
    query: query("B"),
    dispatch: next => {
      state = updateStationSearch(state, next)
    },
    service: {
      async init() { throw new Error("Initialization failed") },
      async getTripsFromStation() {
        reads++
        return []
      },
    },
  })
  expect(reads).toBe(0)
  checkResult({ state, outcome: "failure" })
})

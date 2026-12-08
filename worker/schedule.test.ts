import assert from "node:assert/strict";
import { test } from "node:test";
import { strToU8, zipSync } from "fflate/browser";
import { currentServiceDate } from "@/lib/gtfs/static";
import { publishSchedule, ScheduleStore } from "./schedule";
import { timetable } from "./timetable";
import { boundedFeed } from "./feed-response";

function archive(destination: string) {
  const date = currentServiceDate().replaceAll("-", "");
  const files = {
    "stops.txt":
      'stop_id,stop_name,location_type,parent_station\nSTN_A01,"One, East",1,\nPF_A01,One,0,STN_A01\nSTN_B02,Two,1,\nPF_B02,Two,0,STN_B02',
    "trips.txt": `trip_id,route_id,trip_headsign,direction_id,service_id\nt1,R,${destination},0,today\nt2,B,Two,1,other`,
    "stop_times.txt":
      "trip_id,stop_id,stop_sequence,arrival_time,departure_time\nt1,PF_B02,2,24:10:00,24:11:00\nt1,PF_A01,1,23:50:00,23:51:00\nt2,PF_A01,1,22:00:00,22:01:00",
    "routes.txt": "route_id,route_short_name\nR,Red\nB,Blue",
    "calendar_dates.txt": `service_id,date,exception_type\ntoday,${date},1\nother,${date},2`,
  };
  const zip = zipSync(
    Object.fromEntries(
      Object.entries(files).map(([name, csv]) => [name, strToU8(csv)]),
    ),
  );
  return new Response(Uint8Array.from(zip));
}

test("KV publication preserves service exceptions, trip paths and the last complete schedule", async () => {
  const values = new Map<string, string>();
  let writes = 0;
  let fail = false;
  const kv = {
    async get<T>(key: string): Promise<T | null> {
      const value = values.get(key);
      return value === undefined ? null : JSON.parse(value);
    },
    async put(key: string, value: string) {
      if (fail) throw new Error("simulated write failure");
      values.set(key, value);
      writes++;
    },
  };
  const first = archive("Two");
  const identical = first.clone();
  await publishSchedule(kv, first);
  const initialWrites = writes;
  await publishSchedule(kv, identical);
  assert.equal(writes, initialWrites);
  fail = true;
  await assert.rejects(
    publishSchedule(kv, archive("Changed")),
    /write failure/,
  );
  const store = new ScheduleStore();
  const day = await store.day(kv);
  const { feed, station } = await store.stationFeed(kv, day, "One, East");
  assert.deepEqual([...feed.activeServiceIds], ["today"]);
  assert.deepEqual(feed.routeIdsByStationId.get(station.id), ["Red", "R"]);
  assert.deepEqual(
    feed.trips.map((t) => t.tripId),
    ["t1"],
  );
  assert.deepEqual(feed.trips[0].stopPattern, ["PF_A01", "PF_B02"]);
  assert.deepEqual(
    feed.trips[0].stopTimes.map((t) => t.stopId),
    ["PF_A01"],
  );
  assert.equal(timetable(station, feed).departures[0].destination, "Two");
  const second = await store.stationFeed(kv, day, "B02");
  assert.equal(
    second.feed.trips[0].stopTimes[0].departureSeconds,
    24 * 3600 + 11 * 60,
  );
});

test("oversized feeds stop before a decoder can buffer the full response", async () => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(4));
      controller.enqueue(new Uint8Array(5));
      controller.close();
    },
  });
  await assert.rejects(
    boundedFeed(new Response(body), 8).arrayBuffer(),
    /memory budget/,
  );
});

import { unzipSync } from "fflate/browser";
import {
  activeServices,
  currentServiceDate,
  parseSchedule,
  requireStation,
  routesAtStations,
  stationsByStop,
  type CsvRow,
  type GtfsStation,
  type StaticFeed,
  type StaticTrip,
} from "@/lib/gtfs/static";
import { APP_CONFIG } from "@/lib/config";
import { WMATA_CONFIG, wmataApiHeaders } from "@/lib/wmata";
import { boundedFeed } from "./feed-response";

const INDEX_KEY = "schedule:v1:current";
const STATIONS_PER_SHARD = 4;
const SNAPSHOT_TTL = 30 * 86400;
const MAX_ARCHIVE_BYTES = 8 * 1024 * 1024;
const MAX_TABLE_BYTES = 20 * 1024 * 1024;
const tables = new Set([
  "stops.txt",
  "trips.txt",
  "routes.txt",
  "calendar.txt",
  "calendar_dates.txt",
  "stop_times.txt",
]);

type Pattern = Omit<StaticTrip, "tripId" | "stopTimes">;
type Event = [
  tripId: string,
  pattern: number,
  offset: number,
  arrival: number,
  departure: number,
  sequence: number,
];
type Shard = Record<string, Event[]>;
type Index = {
  version: string;
  loadedAt: string;
  stations: GtfsStation[];
  patterns: Pattern[];
  calendar: CsvRow[];
  exceptions: CsvRow[];
  serviceIds: string[];
};

function indexArchive(bytes: Uint8Array, version: string) {
  let inflated = 0;
  const files = unzipSync(bytes, {
    filter(entry) {
      if (!tables.has(entry.name)) return false;
      inflated += entry.originalSize;
      if (inflated > MAX_TABLE_BYTES)
        throw new Error("GTFS tables exceed the configured memory budget.");
      return true;
    },
  });
  const decoder = new TextDecoder();
  const schedule = parseSchedule((name) => {
    const text = decoder.decode(files[name]);
    delete files[name];
    return text;
  });
  if (!schedule.stations.length || !schedule.trips.length)
    throw new Error("WMATA static feed has no rail stations or trips.");

  const patterns: Pattern[] = [];
  const patternIds = new Map<string, number>();
  const stationShards = new Map(
    schedule.stations.map((station, i) => [
      station.id,
      Math.floor(i / STATIONS_PER_SHARD),
    ]),
  );
  const shards: Shard[] = Array.from(
    { length: Math.ceil(schedule.stations.length / STATIONS_PER_SHARD) },
    () => ({}),
  );
  for (const { tripId, stopTimes, ...pattern } of schedule.trips) {
    const key = JSON.stringify(pattern);
    let patternId = patternIds.get(key);
    if (patternId === undefined) {
      patternId = patterns.push(pattern) - 1;
      patternIds.set(key, patternId);
    }
    for (const [offset, time] of stopTimes.entries()) {
      const station = schedule.stationByStopId.get(time.stopId);
      if (!station) continue;
      const shard = shards[stationShards.get(station.id)!];
      (shard[station.id] ??= []).push([
        tripId,
        patternId,
        offset,
        time.arrivalSeconds,
        time.departureSeconds,
        time.stopSequence,
      ]);
    }
  }
  const index: Index = {
    version,
    loadedAt: schedule.loadedAt,
    stations: schedule.stations,
    patterns,
    calendar: schedule.calendarRows,
    exceptions: schedule.exceptionRows,
    serviceIds: [...schedule.activeServiceIds],
  };
  return { index, shards };
}

function shardKey(version: string, shard: number) {
  return `schedule:v1:${version}:${shard}`;
}

interface ScheduleWriter {
  get(key: string, type: "json"): Promise<Index | null>;
  put(
    key: string,
    value: string,
    options?: { expirationTtl: number },
  ): Promise<void>;
}

interface ScheduleReader {
  get<Value>(
    key: string,
    options: "json" | { type: "json"; cacheTtl: number },
  ): Promise<Value | null>;
}

export async function refreshSchedule(kv: ScheduleWriter) {
  const response = await fetch(WMATA_CONFIG.staticFeedUrl, {
    headers: wmataApiHeaders(),
    signal: AbortSignal.timeout(APP_CONFIG.network.requestTimeoutMs),
  });
  return publishSchedule(kv, response);
}

export async function publishSchedule(kv: ScheduleWriter, response: Response) {
  if (!response.ok)
    throw new Error(`WMATA static feed returned HTTP ${response.status}.`);
  const bytes = new Uint8Array(
    await boundedFeed(response, MAX_ARCHIVE_BYTES).arrayBuffer(),
  );
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  // Renew immutable shards well before expiry, even for a long-lived feed.
  const week = Math.floor(Date.now() / (7 * 86400_000));
  const version = `${week}-${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  const current = await kv.get(INDEX_KEY, "json");
  if (current?.version === version) return;
  const { index, shards } = indexArchive(bytes, version);
  // Bound write concurrency and publish the manifest only after every shard succeeds.
  for (let i = 0; i < shards.length; i += 3) {
    await Promise.all(
      shards.slice(i, i + 3).map((shard, offset) =>
        kv.put(shardKey(version, i + offset), JSON.stringify(shard), {
          expirationTtl: SNAPSHOT_TTL,
        }),
      ),
    );
  }
  if (current)
    await kv.put(`${INDEX_KEY}:previous`, JSON.stringify(current), {
      expirationTtl: SNAPSHOT_TTL,
    });
  await kv.put(INDEX_KEY, JSON.stringify(index));
  console.log(
    JSON.stringify({
      event: "schedule_published",
      stations: index.stations.length,
      shards: shards.length,
      version,
    }),
  );
}

function serviceDay(index: Index, serviceDate: string) {
  const activeServiceIds =
    index.calendar.length || index.exceptions.length
      ? activeServices(index.calendar, index.exceptions, serviceDate)
      : new Set(index.serviceIds);
  const stationByStopId = stationsByStop(index.stations);
  const feed = {
    loadedAt: index.loadedAt,
    serviceDate,
    activeServiceIds,
    stations: index.stations,
    calendarFileUsed: Boolean(index.calendar.length),
    calendarDatesFileUsed: Boolean(index.exceptions.length),
    stationByStopId,
    routeIdsByStationId: routesAtStations(
      stationByStopId,
      index.patterns.filter((pattern) =>
        activeServiceIds.has(pattern.serviceId),
      ),
    ),
  };
  return { index, feed };
}

export class ScheduleStore {
  private cached?: { day: ReturnType<typeof serviceDay>; until: number };
  private shards = new Map<string, Shard>();

  async day(kv: ScheduleReader) {
    const date = currentServiceDate();
    if (
      this.cached &&
      this.cached.until > Date.now() &&
      this.cached.day.feed.serviceDate === date
    )
      return this.cached.day;
    const index = await kv.get<Index>(INDEX_KEY, {
      type: "json",
      cacheTtl: 60,
    });
    if (!index)
      throw new ScheduleUnavailable("The rail schedule is being initialized.");
    const previous = this.cached?.day;
    const day =
      previous?.index.version === index.version &&
      previous.feed.serviceDate === date
        ? previous
        : serviceDay(index, date);
    this.cached = { day, until: Date.now() + 60_000 };
    return day;
  }

  async stationFeed(
    kv: ScheduleReader,
    day: ReturnType<typeof serviceDay>,
    query: string,
    previous = false,
  ): Promise<{ station: GtfsStation; feed: StaticFeed }> {
    const { index, feed } = day;
    const station = requireStation(index.stations, query);
    const key = shardKey(
      index.version,
      Math.floor(index.stations.indexOf(station) / STATIONS_PER_SHARD),
    );
    let shard = this.shards.get(key);
    if (!shard) {
      const value = await kv.get<Shard>(key, { type: "json", cacheTtl: 3600 });
      if (!value) {
        const prior =
          !previous && (await kv.get<Index>(`${INDEX_KEY}:previous`, "json"));
        if (prior && prior.version !== index.version)
          return this.stationFeed(
            kv,
            serviceDay(prior, feed.serviceDate),
            query,
            true,
          );
        throw new ScheduleUnavailable(
          "The station schedule is propagating. Retry shortly.",
        );
      }
      shard = value;
      // Cache completed data only. Keep at most four shards per isolate.
      if (this.shards.size >= 4)
        this.shards.delete(this.shards.keys().next().value!);
      this.shards.set(key, value);
    }
    const trips = new Map<string, StaticTrip>();
    for (const [
      tripId,
      patternId,
      offset,
      arrivalSeconds,
      departureSeconds,
      stopSequence,
    ] of shard[station.id] ?? []) {
      const pattern = index.patterns[patternId];
      if (!feed.activeServiceIds.has(pattern.serviceId)) continue;
      const trip: StaticTrip = trips.get(tripId) ?? {
        ...pattern,
        tripId,
        stopTimes: [],
      };
      trip.stopTimes.push({
        stopId: pattern.stopPattern[offset],
        arrivalSeconds,
        departureSeconds,
        stopSequence,
      });
      trips.set(tripId, trip);
    }
    return { station, feed: { ...feed, trips: [...trips.values()] } };
  }
}

export class ScheduleUnavailable extends Error {}

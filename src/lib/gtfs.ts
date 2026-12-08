import AdmZip from "adm-zip";
import { APP_CONFIG } from "@/lib/config";
import { WMATA_CONFIG, wmataApiHeaders } from "@/lib/wmata";
import {
  currentServiceDate,
  parseSchedule,
  requireStation,
  routesAtStations,
  type StaticFeed,
} from "./gtfs/static";
import { loadRealtimeFeed, type RealtimeFeed } from "./gtfs/realtime";
import { arrivalsForStation } from "./gtfs/arrivals";

export * from "./gtfs/arrivals";
export * from "./gtfs/realtime";
export type { GtfsStation } from "./gtfs/static";

let staticCache: { expiresAt: number; value: StaticFeed } | null = null;
let staticLoad: Promise<StaticFeed> | null = null;
let realtimeCache: { expiresAt: number; value: RealtimeFeed } | null = null;
let realtimeLoad: Promise<RealtimeFeed> | null = null;

function extract(zip: AdmZip, filename: string): string {
  const entry = zip.getEntry(filename);
  if (!entry) return "";
  return entry
    .getData()
    .toString("utf8")
    .replace(/^\uFEFF/, "");
}

async function loadStaticFeed(): Promise<StaticFeed> {
  const response = await fetch(WMATA_CONFIG.staticFeedUrl, {
    headers: wmataApiHeaders(),
    cache: "no-store",
    signal: AbortSignal.timeout(APP_CONFIG.network.requestTimeoutMs),
  });
  if (!response.ok) {
    throw new Error(`WMATA static feed returned HTTP ${response.status}.`);
  }
  const zip = new AdmZip(Buffer.from(await response.arrayBuffer()));
  const serviceDate = currentServiceDate();
  const schedule = parseSchedule((name) => extract(zip, name), serviceDate);
  return {
    ...schedule,
    routeIdsByStationId: routesAtStations(
      schedule.stationByStopId,
      schedule.trips,
    ),
    serviceDate,
  };
}

async function getStaticFeed(): Promise<StaticFeed> {
  const serviceDate = currentServiceDate();
  if (
    staticCache &&
    staticCache.expiresAt > Date.now() &&
    staticCache.value.serviceDate === serviceDate
  ) {
    return staticCache.value;
  }
  if (!staticLoad) {
    staticLoad = loadStaticFeed().then((value) => {
      staticCache = {
        value,
        expiresAt: Date.now() + APP_CONFIG.cache.staticFeedMs,
      };
      return value;
    });
  }
  try {
    return await staticLoad;
  } finally {
    staticLoad = null;
  }
}

async function getRealtimeFeed(serviceDate: string): Promise<RealtimeFeed> {
  if (
    realtimeCache &&
    realtimeCache.expiresAt > Date.now() &&
    realtimeCache.value.serviceDate === serviceDate
  ) {
    return realtimeCache.value;
  }
  if (!realtimeLoad) {
    realtimeLoad = loadRealtimeFeed(
      serviceDate,
      realtimeCache?.value.serviceDate === serviceDate
        ? realtimeCache.value
        : null,
    ).then((value) => {
      realtimeCache = {
        value,
        expiresAt: Date.now() + APP_CONFIG.cache.realtimeFeedMs,
      };
      return value;
    });
  }
  try {
    return await realtimeLoad;
  } finally {
    realtimeLoad = null;
  }
}

export async function listStations(): Promise<
  { id: string; code: string; name: string }[]
> {
  const feed = await getStaticFeed();
  return feed.stations.map(({ id, code, name }) => ({ id, code, name }));
}

export async function getAlertStationContext(query: string): Promise<{
  id: string;
  stopIds: string[];
  routeIds: string[];
}> {
  const feed = await getStaticFeed();
  const station = requireStation(feed.stations, query);
  return {
    id: station.id,
    stopIds: station.stopIds,
    routeIds: feed.routeIdsByStationId.get(station.id) ?? [],
  };
}

export async function getArrivals(query: string) {
  const feed = await getStaticFeed();
  return arrivalsForStation(
    feed,
    requireStation(feed.stations, query),
    getRealtimeFeed,
  );
}

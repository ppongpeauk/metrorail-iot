import type { InferEnv } from "cf/config";
import type { worker } from "./cloudflare.config";
import { APP_CONFIG } from "@/lib/config";
import { arrivalsForStation } from "@/lib/gtfs/arrivals";
import { loadRealtimeFeed, type RealtimeFeed } from "@/lib/gtfs/realtime";
import { requireStation, StationNotFoundError } from "@/lib/gtfs/static";
import {
  alertsForStation,
  alertTextCacheKey,
  loadAlertFeed,
  readThroughAlertTextCache,
} from "@/lib/station-alerts";
import { generateFormattedText } from "@/lib/service-alert-formatting";
import type { RawAlertFeed } from "@/lib/service-alert-feed";
import {
  refreshSchedule,
  ScheduleStore,
  ScheduleUnavailable,
} from "./schedule";
import { timetable, timetablePage } from "./timetable";
import { boundedFeed } from "./feed-response";

type Env = InferEnv<typeof worker>;

// WMATA feed URLs come from deployment settings. Cache successful public
// transit payloads briefly across displays served by the same Cloudflare edge.
const fetchRealtime: typeof fetch = async (url, init) => {
  const options = {
    ...init,
    cache: undefined,
    cf: {
      cacheEverything: true,
      cacheTtlByStatus: { "200": 8, "201-599": -1 },
    },
  };
  return boundedFeed(await fetch(url, options), 2 * 1024 * 1024);
};

class TransitBackend {
  private schedules = new ScheduleStore();
  private realtime?: { value: RealtimeFeed; until: number };
  private alerts?: { value: RawAlertFeed; until: number };
  private texts = new Map<string, { text: string; until: number }>();

  private async predictions(date: string) {
    const previous =
      this.realtime?.value.serviceDate === date ? this.realtime : undefined;
    if (previous && previous.until > Date.now()) return previous.value;
    const value = await loadRealtimeFeed(
      date,
      previous?.value ?? null,
      fetchRealtime,
    );
    if (!this.realtime || value.fetchedAt >= this.realtime.value.fetchedAt) {
      this.realtime = {
        value,
        until: Date.now() + APP_CONFIG.cache.realtimeFeedMs,
      };
    }
    return value;
  }

  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const json = (
      data: unknown,
      status = 200,
      cache: string = APP_CONFIG.httpCacheControl.noStore,
    ) =>
      Response.json(data, {
        status,
        headers: { "Cache-Control": cache, "Access-Control-Allow-Origin": "*" },
      });
    const path = url.pathname;
    if (
      ![
        "/",
        "/api/stations",
        "/api/schedule",
        "/api/arrivals",
        "/api/alerts",
      ].includes(path)
    )
      return json({ error: "Not found." }, 404);
    const methods = {
      Allow: "GET, HEAD, OPTIONS",
      "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
      "Access-Control-Allow-Origin": "*",
    };
    if (request.method === "OPTIONS")
      return new Response(null, { status: 204, headers: methods });
    if (request.method !== "GET" && request.method !== "HEAD")
      return new Response(null, { status: 405, headers: methods });
    const query =
      url.searchParams.get("station")?.trim() ||
      (path === "/" ? APP_CONFIG.defaultStation.code : "");
    if (path !== "/api/stations" && !query)
      return json({ error: "The station query parameter is required." }, 400);
    try {
      const day = await this.schedules.day(env.TRANSIT);
      if (path === "/api/stations") {
        return json(
          {
            stations: day.index.stations.map(({ id, code, name }) => ({
              id,
              code,
              name,
            })),
          },
          200,
          APP_CONFIG.httpCacheControl.stations,
        );
      }
      if (path === "/api/alerts") {
        const station = requireStation(day.index.stations, query);
        if (!this.alerts || this.alerts.until <= Date.now()) {
          this.alerts = {
            value: await loadAlertFeed(fetchRealtime),
            until: Date.now() + APP_CONFIG.cache.alertFeedMs,
          };
        }
        const context = {
          ...station,
          routeIds: day.feed.routeIdsByStationId.get(station.id) ?? [],
        };
        return json(
          await alertsForStation(
            this.alerts.value,
            context,
            async (hash, input) => {
              const hit = this.texts.get(hash);
              if (hit && hit.until > Date.now()) return hit.text;
              const text = await readThroughAlertTextCache({
                cache: process.env.OPENAI_API_KEY
                  ? {
                      get: (key) => env.TRANSIT.get(key),
                      set: (key, value) =>
                        env.TRANSIT.put(key, value, {
                          expirationTtl:
                            APP_CONFIG.cache.redisAlertTextTtlSeconds,
                        }),
                    }
                  : null,
                cacheKey: alertTextCacheKey(hash),
                generate: () => generateFormattedText(input),
              });
              if (this.texts.size >= APP_CONFIG.cache.formattedTextCacheLimit)
                this.texts.delete(this.texts.keys().next().value!);
              this.texts.set(hash, { text, until: Date.now() + 300_000 });
              return text;
            },
          ),
        );
      }
      const { station, feed } = await this.schedules.stationFeed(
        env.TRANSIT,
        day,
        query,
      );
      if (path === "/api/arrivals")
        return json(
          await arrivalsForStation(feed, station, (date) =>
            this.predictions(date),
          ),
        );
      const data = timetable(station, feed);
      return path === "/"
        ? timetablePage(data, feed.stations)
        : json(data, 200, "public, max-age=60");
    } catch (error) {
      if (error instanceof StationNotFoundError)
        return json({ error: error.message }, 404);
      if (error instanceof ScheduleUnavailable)
        return json({ error: error.message }, 503);
      console.error("Transit API request failed", error);
      return json({ error: "Could not load transit data." }, 500);
    }
  }
}

const backend = new TransitBackend();
const handler = {
  async fetch(request: Request, env: Env) {
    const response = await backend.fetch(request, env);
    return request.method === "HEAD" ? new Response(null, response) : response;
  },
  scheduled: (_event: unknown, env: Env) => refreshSchedule(env.TRANSIT),
};
export default handler;

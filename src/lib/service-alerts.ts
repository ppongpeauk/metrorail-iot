import { createClient, type RedisClientType } from "redis";
import type { TransitAlert } from "@/lib/alert-contract";
import { APP_CONFIG } from "@/lib/config";
import { getAlertStationContext } from "@/lib/gtfs";
import {
  generateFormattedText,
  type AlertFormatInput,
} from "@/lib/service-alert-formatting";
import type { RawAlertFeed } from "@/lib/service-alert-feed";
import {
  alertsForStation,
  loadAlertFeed,
  readThroughAlertTextCache,
  alertTextCacheKey,
  type AlertTextCache,
} from "@/lib/station-alerts";
export {
  sourceHash,
  alertTextCacheKey as redisAlertTextCacheKey,
  readThroughAlertTextCache,
  type AlertTextCache,
} from "@/lib/station-alerts";
export {
  alertAppliesToStation,
  decodeAlertFeed,
  isAlertActive,
} from "@/lib/service-alert-feed";
export {
  alertTypeForSource,
  sanitizeGeneratedAlertText,
} from "@/lib/service-alert-formatting";
export type {
  AlertStationContext,
  RawEntitySelector,
} from "@/lib/service-alert-feed";
export type { FormattedTextResult } from "@/lib/service-alert-formatting";

type FormatCacheEntry = {
  promise: Promise<string>;
  usedAt: number;
};

type RedisClient = RedisClientType;

const formattedTextCache = new Map<string, FormatCacheEntry>();
let feedCache: { expiresAt: number; value: RawAlertFeed } | null = null;
let feedLoad: Promise<RawAlertFeed> | null = null;
let redisClientPromise: Promise<RedisClient | null> | null = null;
let redisRetryAfter = 0;
let lastRedisErrorLogAt = 0;

function pruneFormatCache(): void {
  if (formattedTextCache.size <= APP_CONFIG.cache.formattedTextCacheLimit) {
    return;
  }
  const oldest = [...formattedTextCache.entries()].sort(
    (left, right) => left[1].usedAt - right[1].usedAt,
  );
  for (const [hash] of oldest.slice(
    0,
    formattedTextCache.size - APP_CONFIG.cache.formattedTextCacheLimit,
  )) {
    formattedTextCache.delete(hash);
  }
}

function logRedisError(context: string, reason: unknown): void {
  const now = Date.now();
  if (now - lastRedisErrorLogAt < APP_CONFIG.cache.redisErrorLogIntervalMs) {
    return;
  }
  lastRedisErrorLogAt = now;
  console.error(
    `Could not ${context} the Redis alert text cache.`,
    reason instanceof Error ? reason.message : reason,
  );
}

async function connectRedis(url: string): Promise<RedisClient | null> {
  const client = createClient({
    url,
    disableOfflineQueue: true,
    socket: {
      connectTimeout: 2_000,
      reconnectStrategy: (retries) =>
        retries >= 2 ? false : Math.min(250 * 2 ** retries, 1_000),
    },
  });
  client.on("error", (reason) => logRedisError("connect to", reason));

  try {
    await client.connect();
    return client;
  } catch (reason: unknown) {
    client.destroy();
    redisClientPromise = null;
    redisRetryAfter = Date.now() + APP_CONFIG.cache.redisRetryDelayMs;
    logRedisError("connect to", reason);
    return null;
  }
}

async function getRedisClient(): Promise<RedisClient | null> {
  const url = process.env.REDIS_URL;
  if (!url || Date.now() < redisRetryAfter) {
    return null;
  }
  if (redisClientPromise) {
    const existing = await redisClientPromise;
    if (existing?.isOpen) return existing;
    redisClientPromise = null;
  }
  redisClientPromise = connectRedis(url);
  return redisClientPromise;
}

async function persistentFormattedText(
  hash: string,
  input: AlertFormatInput,
): Promise<string> {
  const client = await getRedisClient();
  const cacheKey = alertTextCacheKey(hash);
  const cache: AlertTextCache | null = client
    ? {
        get: (key) => client.get(key),
        set: async (key, value) => {
          await client.set(key, value, {
            EX: APP_CONFIG.cache.redisAlertTextTtlSeconds,
          });
        },
      }
    : null;
  return readThroughAlertTextCache({
    cache,
    cacheKey,
    generate: () => generateFormattedText(input),
    onError: logRedisError,
  });
}

function cachedFormattedText(
  hash: string,
  input: AlertFormatInput,
): Promise<string> {
  const cached = formattedTextCache.get(hash);
  if (cached) {
    cached.usedAt = Date.now();
    return cached.promise;
  }

  const entry = {
    promise: persistentFormattedText(hash, input),
    usedAt: Date.now(),
  };
  formattedTextCache.set(hash, entry);
  void entry.promise.catch(() => {
    if (formattedTextCache.get(hash)?.promise === entry.promise) {
      formattedTextCache.delete(hash);
    }
  });
  pruneFormatCache();
  return entry.promise;
}

async function getAlertFeed(): Promise<RawAlertFeed> {
  if (feedCache && feedCache.expiresAt > Date.now()) {
    return feedCache.value;
  }
  if (!feedLoad) {
    feedLoad = loadAlertFeed().then((value) => {
      feedCache = {
        value,
        expiresAt: Date.now() + APP_CONFIG.cache.alertFeedMs,
      };
      return value;
    });
  }
  try {
    return await feedLoad;
  } finally {
    feedLoad = null;
  }
}

export async function getServiceAlerts(
  stationQuery: string,
): Promise<{ alerts: TransitAlert[]; fetchedAt: string }> {
  const [feed, context] = await Promise.all([
    getAlertFeed(),
    getAlertStationContext(stationQuery),
  ]);
  return alertsForStation(feed, context, cachedFormattedText);
}

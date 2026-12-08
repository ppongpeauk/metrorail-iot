import { createHash } from "node:crypto";
import type { TransitAlert } from "@/lib/alert-contract";
import { APP_CONFIG } from "@/lib/config";
import {
  FORMAT_PROMPT_VERSION,
  alertTypeForSource,
  openAISettings,
  type AlertFormatInput,
  type FormattedTextResult,
} from "@/lib/service-alert-formatting";
import {
  alertAppliesToStation,
  decodeAlertFeed,
  englishText,
  isAlertActive,
  type AlertStationContext,
  type RawEntitySelector,
  type RawAlertFeed,
} from "@/lib/service-alert-feed";
import { WMATA_CONFIG, wmataApiHeaders } from "@/lib/wmata";

type AlertCandidate = {
  id: string;
  hash: string;
  severity: number;
  input: AlertFormatInput;
};

export type AlertTextCache = {
  get: (key: string) => Promise<string | null>;
  set: (key: string, value: string) => Promise<void>;
};

export function sourceHash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function alertTextCacheKey(hash: string): string {
  return `metrorail-live:alert-text:${FORMAT_PROMPT_VERSION}:${hash}`;
}

export async function readThroughAlertTextCache({
  cache,
  cacheKey,
  generate,
  onError = (operation, reason) =>
    console.error(`Could not ${operation} the alert text cache.`, reason),
}: {
  cache: AlertTextCache | null;
  cacheKey: string;
  generate: () => Promise<FormattedTextResult>;
  onError?: (operation: "read from" | "write to", reason: unknown) => void;
}): Promise<string> {
  if (cache) {
    try {
      const cached = await cache.get(cacheKey);
      if (cached !== null) return cached;
    } catch (reason: unknown) {
      onError("read from", reason);
    }
  }

  const generated = await generate();
  if (cache && generated.cacheable) {
    try {
      await cache.set(cacheKey, generated.text);
    } catch (reason: unknown) {
      onError("write to", reason);
    }
  }
  return generated.text;
}

export async function loadAlertFeed(
  fetchFeed: typeof fetch = fetch,
): Promise<RawAlertFeed> {
  const response = await fetchFeed(WMATA_CONFIG.alertsUrl, {
    headers: wmataApiHeaders(),
    cache: "no-store",
    signal: AbortSignal.timeout(APP_CONFIG.network.requestTimeoutMs),
  });
  if (!response.ok) {
    throw new Error(`WMATA alerts returned HTTP ${response.status}.`);
  }
  return decodeAlertFeed(new Uint8Array(await response.arrayBuffer()));
}

function routeIdsForSelectors(selectors: RawEntitySelector[]): string[] {
  return [
    ...new Set(
      selectors
        .map(({ routeId }) => routeId?.trim())
        .filter((routeId): routeId is string => Boolean(routeId)),
    ),
  ];
}

type AlertEntity = RawAlertFeed["entity"][number];

function candidateForAlert(
  entity: AlertEntity,
  context: AlertStationContext,
  nowSeconds: number,
  formatSettings: ReturnType<typeof openAISettings>,
): AlertCandidate | null {
  const { alert, id } = entity;
  if (!alert) return null;

  const selectors = alert.informedEntity;
  if (
    !isAlertActive(alert.activePeriod, nowSeconds) ||
    !alertAppliesToStation(selectors, context)
  ) {
    return null;
  }

  const header = englishText(alert.headerText);
  const description = englishText(alert.descriptionText);
  const sourceText = description || header;
  if (!sourceText) return null;

  let routeIds = routeIdsForSelectors(selectors);
  const type = alertTypeForSource(alert.effect, `${header}\n${description}`);
  if (
    type === "service" &&
    !routeIds.length &&
    selectors.some(({ stopId }) => Boolean(stopId))
  ) {
    routeIds = context.routeIds;
  }

  const hash = sourceHash(
    JSON.stringify({
      baseURL: formatSettings.baseURL,
      model: formatSettings.model,
      prompt: FORMAT_PROMPT_VERSION,
      header,
      description,
      routeIds,
      type,
    }),
  );
  return {
    id: id || hash,
    hash,
    severity: alert.severityLevel ?? 0,
    input: {
      description,
      header,
      routeIds,
      sourceText,
      type,
    },
  };
}

function uniqueCandidates(candidates: AlertCandidate[]): AlertCandidate[] {
  return [
    ...new Map(
      candidates.map((candidate) => [candidate.hash, candidate]),
    ).values(),
  ].sort((left, right) => right.severity - left.severity);
}

function fetchedAtForFeed(feed: RawAlertFeed): string {
  const timestampSeconds = Number(feed.header.timestamp);
  return Number.isFinite(timestampSeconds) && timestampSeconds > 0
    ? new Date(timestampSeconds * 1000).toISOString()
    : new Date().toISOString();
}

export async function alertsForStation(
  feed: RawAlertFeed,
  context: AlertStationContext,
  formatText: (hash: string, input: AlertFormatInput) => Promise<string>,
): Promise<{ alerts: TransitAlert[]; fetchedAt: string }> {
  const formatSettings = openAISettings();
  const nowSeconds = Date.now() / 1000;
  const candidates = feed.entity
    .map((entity) =>
      candidateForAlert(entity, context, nowSeconds, formatSettings),
    )
    .filter((candidate): candidate is AlertCandidate => candidate !== null);
  const sortedCandidates = uniqueCandidates(candidates);
  const alerts = await Promise.all(
    sortedCandidates.map(async ({ hash, id, input }) => ({
      id,
      sourceHash: hash,
      text: await formatText(hash, input),
      type: input.type,
    })),
  );

  return {
    alerts,
    fetchedAt: fetchedAtForFeed(feed),
  };
}

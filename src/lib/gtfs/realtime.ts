import GtfsRealtimeBindings from "gtfs-realtime-bindings";
import {
  occupancyStatuses,
  occupancySymbolCount,
  type OccupancyStatus,
} from "@/lib/arrival-contract";
import { APP_CONFIG } from "@/lib/config";
import { WMATA_CONFIG, wmataApiHeaders } from "@/lib/wmata";

type RealtimeUpdate = {
  predictedEpochSeconds: number | null;
  delaySeconds: number | null;
  canceled: boolean;
  timestampSeconds: number | null;
};

export type RealtimeFeed = {
  fetchedAt: string;
  serviceDate: string;
  tripUpdatesTimestampSeconds: number | null;
  vehiclePositionsTimestampSeconds: number | null;
  updates: Map<string, RealtimeUpdate>;
  canceledTrips: Map<string, number | null>;
  statusByTripStop: Map<string, VehicleStopObservation>;
  vehicleLicensePlateByTrip: Map<string, string>;
  occupancyStatusByTrip: Map<string, OccupancyStatus>;
  vehiclePositionsAvailable: boolean;
  vehiclePositionsError: string | null;
};

export type VehicleStopStatus = "IN_TRANSIT_TO" | "ARR" | "BRD";

export type VehicleStopObservation = {
  status: VehicleStopStatus;
  timestampSeconds: number | null;
};

function toNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function timestampSeconds(
  value: object | null | undefined,
  fallback: number | null,
): number | null {
  if (!value || !Object.hasOwn(value, "timestamp")) return fallback;
  const timestamp = toNumber((value as { timestamp?: unknown }).timestamp);
  return timestamp !== null && timestamp > 0 ? timestamp : fallback;
}

export function isFreshRealtimeTimestamp(
  timestamp: number | null,
  nowMs: number,
): boolean {
  if (timestamp === null) return false;
  const timestampMs = timestamp * 1000;
  return (
    timestampMs >= nowMs - APP_CONFIG.cache.maxRealtimeAgeMs &&
    timestampMs <= nowMs + APP_CONFIG.cache.maxRealtimeFutureSkewMs
  );
}

function occupancyStatus(value: unknown): OccupancyStatus | null {
  const numericValue = toNumber(value);
  if (
    numericValue !== null &&
    numericValue >= 0 &&
    numericValue < occupancyStatuses.length
  ) {
    return occupancyStatuses[numericValue];
  }
  const textValue = String(value ?? "").toUpperCase();
  return occupancyStatuses.find((status) => status === textValue) ?? null;
}

export async function loadRealtimeFeed(
  serviceDate: string,
  previous: RealtimeFeed | null,
  fetchFeed: typeof fetch = fetch,
): Promise<RealtimeFeed> {
  const fetchedAt = new Date().toISOString();
  const [tripUpdatesResult, vehiclePositionsResult] = await Promise.allSettled([
    fetchFeed(WMATA_CONFIG.tripUpdatesUrl, {
      headers: wmataApiHeaders(),
      cache: "no-store",
      signal: AbortSignal.timeout(APP_CONFIG.network.requestTimeoutMs),
    }),
    fetchFeed(WMATA_CONFIG.vehiclePositionsUrl, {
      headers: wmataApiHeaders(),
      cache: "no-store",
      signal: AbortSignal.timeout(APP_CONFIG.network.requestTimeoutMs),
    }),
  ]);
  if (tripUpdatesResult.status === "rejected") {
    throw tripUpdatesResult.reason;
  }
  const response = tripUpdatesResult.value;
  if (!response.ok) {
    throw new Error(`WMATA trip updates returned HTTP ${response.status}.`);
  }
  const feed = GtfsRealtimeBindings.transit_realtime.FeedMessage.decode(
    new Uint8Array(await response.arrayBuffer()),
  );
  let tripUpdatesTimestampSeconds = timestampSeconds(feed.header, null);
  let updates = new Map<string, RealtimeUpdate>();
  let canceledTrips = new Map<string, number | null>();

  if (
    previous &&
    !isRealtimeSnapshotCurrent(
      previous.tripUpdatesTimestampSeconds,
      tripUpdatesTimestampSeconds,
    )
  ) {
    tripUpdatesTimestampSeconds = previous.tripUpdatesTimestampSeconds;
    updates = previous.updates;
    canceledTrips = previous.canceledTrips;
  } else {
    const compactServiceDate = serviceDate.replaceAll("-", "");
    for (const entity of feed.entity || []) {
      const tripUpdate = entity.tripUpdate;
      const tripId = tripUpdate?.trip?.tripId;
      if (!tripUpdate || !tripId) continue;
      const startDate = tripUpdate.trip?.startDate?.trim();
      if (startDate && startDate !== compactServiceDate) continue;
      const updateTimestampSeconds = timestampSeconds(
        tripUpdate,
        tripUpdatesTimestampSeconds,
      );
      const tripRelationship = toNumber(tripUpdate.trip?.scheduleRelationship);
      const tripRelationshipText = String(
        tripUpdate.trip?.scheduleRelationship ?? "",
      ).toUpperCase();
      const tripCanceled =
        tripRelationship === 3 || tripRelationshipText.includes("CANCELED");
      if (tripCanceled) {
        canceledTrips.set(tripId, updateTimestampSeconds);
      }
      for (const stopUpdate of tripUpdate.stopTimeUpdate || []) {
        const stopId = stopUpdate.stopId?.trim() || null;
        const stopSequence = Object.hasOwn(stopUpdate, "stopSequence")
          ? toNumber(stopUpdate.stopSequence)
          : null;
        const key = realtimeStopKey(tripId, stopId, stopSequence);
        if (!key) continue;
        const relationship = toNumber(stopUpdate.scheduleRelationship);
        const relationshipText = String(
          stopUpdate.scheduleRelationship ?? "",
        ).toUpperCase();
        const canceled =
          tripCanceled ||
          relationship === 1 ||
          relationship === 3 ||
          relationshipText.includes("SKIPPED") ||
          relationshipText.includes("CANCELED");
        const absoluteArrival = toNumber(stopUpdate.arrival?.time);
        const absoluteDeparture = toNumber(stopUpdate.departure?.time);
        const delaySeconds =
          toNumber(stopUpdate.arrival?.delay) ??
          toNumber(stopUpdate.departure?.delay);
        const existing = updates.get(key);
        if (
          existing?.timestampSeconds != null &&
          updateTimestampSeconds !== null &&
          existing.timestampSeconds > updateTimestampSeconds
        ) {
          continue;
        }
        updates.set(key, {
          predictedEpochSeconds: absoluteArrival ?? absoluteDeparture,
          delaySeconds,
          canceled,
          timestampSeconds: updateTimestampSeconds,
        });
      }
    }
  }

  let vehiclePositionsAvailable = false;
  let vehiclePositionsError: string | null = null;
  let vehiclePositionsTimestampSeconds: number | null = null;
  let statusByTripStop = new Map<string, VehicleStopObservation>();
  let vehicleLicensePlateByTrip = new Map<string, string>();
  let occupancyStatusByTrip = new Map<string, OccupancyStatus>();
  try {
    if (vehiclePositionsResult.status === "rejected") {
      throw vehiclePositionsResult.reason;
    }
    const vehicleResponse = vehiclePositionsResult.value;
    if (!vehicleResponse.ok) {
      throw new Error(
        `WMATA vehicle positions returned HTTP ${vehicleResponse.status}.`,
      );
    }
    const vehicleFeed =
      GtfsRealtimeBindings.transit_realtime.FeedMessage.decode(
        new Uint8Array(await vehicleResponse.arrayBuffer()),
      );
    vehiclePositionsAvailable = true;
    vehiclePositionsTimestampSeconds = timestampSeconds(
      vehicleFeed.header,
      null,
    );
    if (
      previous &&
      !isRealtimeSnapshotCurrent(
        previous.vehiclePositionsTimestampSeconds,
        vehiclePositionsTimestampSeconds,
      )
    ) {
      vehiclePositionsTimestampSeconds =
        previous.vehiclePositionsTimestampSeconds;
      statusByTripStop = previous.statusByTripStop;
      vehicleLicensePlateByTrip = previous.vehicleLicensePlateByTrip;
      occupancyStatusByTrip = previous.occupancyStatusByTrip;
    } else {
      const compactServiceDate = serviceDate.replaceAll("-", "");
      for (const entity of vehicleFeed.entity || []) {
        const vehicle = entity.vehicle;
        const tripId = vehicle?.trip?.tripId;
        if (!vehicle || !tripId) continue;
        const startDate = vehicle.trip?.startDate?.trim();
        if (startDate && startDate !== compactServiceDate) continue;

        const licensePlate = vehicle.vehicle?.licensePlate?.trim();
        if (licensePlate) {
          vehicleLicensePlateByTrip.set(tripId, licensePlate);
        }
        const vehicleOccupancy = Object.hasOwn(vehicle, "occupancyStatus")
          ? occupancyStatus(vehicle.occupancyStatus)
          : null;
        const carriageOccupancies = (vehicle.multiCarriageDetails ?? [])
          .flatMap((carriage) => {
            if (!Object.hasOwn(carriage, "occupancyStatus")) return [];
            const status = occupancyStatus(carriage.occupancyStatus);
            return status ? [status] : [];
          })
          .sort(
            (left, right) =>
              occupancySymbolCount(right) - occupancySymbolCount(left),
          );
        const resolvedOccupancy = vehicleOccupancy ?? carriageOccupancies[0];
        if (resolvedOccupancy) {
          occupancyStatusByTrip.set(tripId, resolvedOccupancy);
        }
        if (!Object.hasOwn(vehicle, "currentStopSequence")) continue;

        const stopId = vehicle.stopId?.trim() || null;
        const stopSequence = toNumber(vehicle.currentStopSequence);
        const key = vehicleStopKey(tripId, stopId, stopSequence);
        if (!key) continue;
        const status = toNumber(vehicle.currentStatus);
        const statusText = String(vehicle.currentStatus ?? "").toUpperCase();
        const label =
          status === 0 || statusText.includes("INCOMING_AT")
            ? "ARR"
            : status === 1 || statusText.includes("STOPPED_AT")
              ? "BRD"
              : status === 2 || statusText.includes("IN_TRANSIT_TO")
                ? "IN_TRANSIT_TO"
                : null;
        if (!label) continue;
        const observation: VehicleStopObservation = {
          status: label,
          timestampSeconds: timestampSeconds(
            vehicle,
            vehiclePositionsTimestampSeconds,
          ),
        };
        const existing = statusByTripStop.get(key);
        if (
          existing?.timestampSeconds != null &&
          observation.timestampSeconds !== null &&
          existing.timestampSeconds > observation.timestampSeconds
        ) {
          continue;
        }
        statusByTripStop.set(key, observation);
      }
    }
  } catch (reason: unknown) {
    vehiclePositionsError =
      reason instanceof Error
        ? reason.message
        : "Vehicle positions feed unavailable.";
    if (previous) {
      vehiclePositionsTimestampSeconds =
        previous.vehiclePositionsTimestampSeconds;
      statusByTripStop = previous.statusByTripStop;
      vehicleLicensePlateByTrip = previous.vehicleLicensePlateByTrip;
      occupancyStatusByTrip = previous.occupancyStatusByTrip;
    }
  }

  return {
    fetchedAt,
    serviceDate,
    tripUpdatesTimestampSeconds,
    vehiclePositionsTimestampSeconds,
    updates,
    canceledTrips,
    statusByTripStop,
    vehicleLicensePlateByTrip,
    occupancyStatusByTrip,
    vehiclePositionsAvailable,
    vehiclePositionsError,
  };
}

export function freshVehicleStopStatus(
  observation: VehicleStopObservation | undefined,
  tripUpdateTimestampSeconds: number | null,
  nowMs: number,
): VehicleStopStatus | undefined {
  if (!observation || observation.timestampSeconds === null) {
    return undefined;
  }
  const observationMs = observation.timestampSeconds * 1000;
  if (
    observationMs < nowMs - APP_CONFIG.cache.maxRealtimeAgeMs ||
    observationMs > nowMs + APP_CONFIG.cache.maxRealtimeFutureSkewMs
  ) {
    return undefined;
  }
  if (
    tripUpdateTimestampSeconds !== null &&
    Math.abs(observationMs - tripUpdateTimestampSeconds * 1000) >
      APP_CONFIG.cache.maxFeedSkewMs
  ) {
    return undefined;
  }
  return observation.status;
}

export function isRealtimeSnapshotCurrent(
  previousTimestampSeconds: number | null,
  nextTimestampSeconds: number | null,
): boolean {
  if (previousTimestampSeconds === null) return true;
  return (
    nextTimestampSeconds !== null &&
    nextTimestampSeconds >= previousTimestampSeconds
  );
}

export function realtimeStopKey(
  tripId: string,
  stopId: string | null,
  stopSequence: number | null,
): string | null {
  if (stopId && stopSequence !== null) {
    return `${tripId}|${stopId}|${stopSequence}`;
  }
  if (stopId) return `${tripId}|${stopId}`;
  if (stopSequence !== null) return `${tripId}||${stopSequence}`;
  return null;
}

export function vehicleStopKey(
  tripId: string,
  stopId: string | null,
  stopSequence: number | null,
): string | null {
  if (stopSequence === null) return null;
  return realtimeStopKey(tripId, stopId, stopSequence);
}

import { APP_CONFIG } from "@/lib/config";
import { serviceMidnight, type GtfsStation, type StaticFeed } from "./static";
import {
  freshVehicleStopStatus,
  isFreshRealtimeTimestamp,
  realtimeStopKey,
  type RealtimeFeed,
  type VehicleStopStatus,
} from "./realtime";

export function arrivalMinutesText(
  epochMs: number,
  nowMs: number,
  vehicleStatus: VehicleStopStatus | undefined,
  delaySeconds: number | null,
): string {
  if (vehicleStatus === "ARR" || vehicleStatus === "BRD") {
    return vehicleStatus;
  }
  if (isDelayedArrival(delaySeconds)) return "DLY";
  const seconds = Math.round((epochMs - nowMs) / 1000);
  return `${Math.max(1, Math.round(seconds / 60))} min`;
}

export function isDelayedArrival(delaySeconds: number | null): boolean {
  return (
    delaySeconds !== null &&
    delaySeconds * 1000 >= APP_CONFIG.cache.delayedThresholdMs
  );
}

export function arrivalStatusPriority(minutesText: string): number {
  if (minutesText === "BRD") return 0;
  if (minutesText === "ARR" || minutesText === "Now") return 1;
  return 2;
}

export function isArrivalTimeEligible(
  predictedMs: number,
  nowMs: number,
  vehicleStatus: VehicleStopStatus | undefined,
): boolean {
  if (vehicleStatus === "IN_TRANSIT_TO" && predictedMs < nowMs) {
    return false;
  }
  return (
    predictedMs >= nowMs - APP_CONFIG.cache.arrivalPastToleranceMs &&
    predictedMs <= nowMs + APP_CONFIG.cache.arrivalWindowMs
  );
}

export async function arrivalsForStation(
  staticFeed: StaticFeed,
  station: GtfsStation,
  getRealtimeFeed: (serviceDate: string) => Promise<RealtimeFeed>,
) {
  let realtime: RealtimeFeed | null = null;
  let realtimeError: string | null = null;
  try {
    realtime = await getRealtimeFeed(staticFeed.serviceDate);
  } catch (reason: unknown) {
    realtimeError =
      reason instanceof Error ? reason.message : "Realtime feed unavailable.";
  }

  const now = Date.now();
  const midnight = serviceMidnight(staticFeed.serviceDate).getTime();
  const stopIds = new Set(station.stopIds);
  const arrivals = [];

  for (const trip of staticFeed.trips) {
    for (const stopTime of trip.stopTimes) {
      if (!stopIds.has(stopTime.stopId)) continue;
      const scheduledMs = midnight + stopTime.arrivalSeconds * 1000;
      const exactStopKey = realtimeStopKey(
        trip.tripId,
        stopTime.stopId,
        stopTime.stopSequence,
      );
      const stopOnlyKey = realtimeStopKey(trip.tripId, stopTime.stopId, null);
      const sequenceOnlyKey = realtimeStopKey(
        trip.tripId,
        null,
        stopTime.stopSequence,
      );
      const updateCandidate =
        (exactStopKey ? realtime?.updates.get(exactStopKey) : undefined) ||
        (stopOnlyKey ? realtime?.updates.get(stopOnlyKey) : undefined) ||
        (sequenceOnlyKey ? realtime?.updates.get(sequenceOnlyKey) : undefined);
      const update =
        updateCandidate &&
        isFreshRealtimeTimestamp(updateCandidate.timestampSeconds, now)
          ? updateCandidate
          : undefined;
      const canceledTimestamp = realtime?.canceledTrips.get(trip.tripId);
      if (
        (canceledTimestamp !== undefined &&
          isFreshRealtimeTimestamp(canceledTimestamp, now)) ||
        update?.canceled
      ) {
        continue;
      }
      const vehicleObservation =
        (exactStopKey
          ? realtime?.statusByTripStop.get(exactStopKey)
          : undefined) ||
        (sequenceOnlyKey
          ? realtime?.statusByTripStop.get(sequenceOnlyKey)
          : undefined);
      const vehicleStatus = freshVehicleStopStatus(
        vehicleObservation,
        update?.timestampSeconds ?? null,
        now,
      );

      let predictedMs = scheduledMs;
      let isRealtime = vehicleStatus !== undefined;
      let delaySeconds: number | null = null;
      if (update) {
        isRealtime = true;
        delaySeconds = update.delaySeconds;
        if (update.predictedEpochSeconds !== null) {
          predictedMs = update.predictedEpochSeconds * 1000;
        } else if (update.delaySeconds !== null) {
          predictedMs = scheduledMs + update.delaySeconds * 1000;
        }
        if (delaySeconds === null) {
          delaySeconds = Math.round((predictedMs - scheduledMs) / 1000);
        }
      }

      // Static GTFS stop times are only the schedule baseline. Do not expose
      // a row unless this trip/stop has corresponding realtime evidence.
      if (!isRealtime) continue;

      if (!isArrivalTimeEligible(predictedMs, now, vehicleStatus)) {
        continue;
      }
      const upcomingStops = trip.stopPattern.flatMap((stopId) => {
        const upcomingStation = staticFeed.stationByStopId.get(stopId);
        return upcomingStation
          ? [
              {
                id: upcomingStation.id,
                name: upcomingStation.name,
                routeIds:
                  staticFeed.routeIdsByStationId.get(upcomingStation.id) ?? [],
              },
            ]
          : [];
      });
      arrivals.push({
        tripId: trip.tripId,
        stopId: stopTime.stopId,
        routeId: trip.routeId,
        route: trip.route,
        destination: trip.destination,
        directionId: trip.directionId,
        scheduledTime: new Date(scheduledMs).toISOString(),
        predictedTime: new Date(predictedMs).toISOString(),
        minutesText: arrivalMinutesText(
          predictedMs,
          now,
          vehicleStatus,
          delaySeconds,
        ),
        vehicleLicensePlate:
          realtime?.vehicleLicensePlateByTrip.get(trip.tripId) ?? null,
        occupancyStatus:
          realtime?.occupancyStatusByTrip.get(trip.tripId) ?? null,
        isRealtime,
        delaySeconds,
        upcomingStops,
      });
    }
  }

  arrivals.sort((left, right) => {
    const statusDifference =
      arrivalStatusPriority(left.minutesText) -
      arrivalStatusPriority(right.minutesText);
    if (statusDifference !== 0) return statusDifference;
    return (
      new Date(left.predictedTime).getTime() -
      new Date(right.predictedTime).getTime()
    );
  });

  return {
    station: { id: station.id, code: station.code, name: station.name },
    arrivals: arrivals.slice(0, 60),
    fetchedAt: new Date().toISOString(),
    calendar: {
      serviceDate: staticFeed.serviceDate,
      activeServiceCount: staticFeed.activeServiceIds.size,
      calendarFileUsed: staticFeed.calendarFileUsed,
      calendarDatesFileUsed: staticFeed.calendarDatesFileUsed,
    },
    realtime: {
      available: realtime !== null,
      error: realtimeError || realtime?.vehiclePositionsError || null,
      fetchedAt: realtime?.fetchedAt || null,
      vehiclePositionsAvailable: realtime?.vehiclePositionsAvailable || false,
      tripUpdatesTimestamp:
        realtime?.tripUpdatesTimestampSeconds !== null &&
        realtime?.tripUpdatesTimestampSeconds !== undefined
          ? new Date(realtime.tripUpdatesTimestampSeconds * 1000).toISOString()
          : null,
      vehiclePositionsTimestamp:
        realtime?.vehiclePositionsTimestampSeconds !== null &&
        realtime?.vehiclePositionsTimestampSeconds !== undefined
          ? new Date(
              realtime.vehiclePositionsTimestampSeconds * 1000,
            ).toISOString()
          : null,
    },
  };
}

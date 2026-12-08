const TIME_ZONE = "America/New_York";

export type CsvRow = Record<string, string>;

export type GtfsStation = {
  id: string;
  code: string;
  name: string;
  stopIds: string[];
};

export type StaticStopTime = {
  stopId: string;
  arrivalSeconds: number;
  departureSeconds: number;
  stopSequence: number;
};

export type StaticTrip = {
  tripId: string;
  routeId: string;
  route: string;
  destination: string;
  directionId: string | null;
  serviceId: string;
  stopTimes: StaticStopTime[];
  stopPattern: string[];
};

export type StaticFeed = {
  loadedAt: string;
  stations: GtfsStation[];
  trips: StaticTrip[];
  activeServiceIds: Set<string>;
  serviceDate: string;
  calendarFileUsed: boolean;
  calendarDatesFileUsed: boolean;
  stationByStopId: Map<string, GtfsStation>;
  routeIdsByStationId: Map<string, string[]>;
};

function* parseCsv(text: string): Generator<CsvRow> {
  let headers: string[] | undefined;
  let fields: string[] = [];
  let start = 0;
  let quoted = false;
  for (let index = 0; index <= text.length; index++) {
    const char = text[index];
    if (char === '"') {
      if (quoted && text[index + 1] === '"') index++;
      else quoted = !quoted;
      continue;
    }
    if (
      quoted ||
      (char !== "," && char !== "\r" && char !== "\n" && char !== undefined)
    )
      continue;
    const raw = text.slice(start, index);
    fields.push(
      raw.startsWith('"') ? raw.slice(1, -1).replaceAll('""', '"') : raw,
    );
    if (char !== ",") {
      if (fields.some(Boolean)) {
        if (headers) {
          const row: CsvRow = {};
          for (let column = 0; column < headers.length; column++)
            row[headers[column]] = fields[column] ?? "";
          yield row;
        } else headers = fields;
      }
      fields = [];
      if (char === "\r" && text[index + 1] === "\n") index++;
    }
    start = index + 1;
  }
}

function parseSeconds(value: string): number | null {
  const [hours, minutes, seconds] = value.split(":").map(Number);
  if (![hours, minutes, seconds].every(Number.isFinite)) return null;
  return hours * 3600 + minutes * 60 + seconds;
}

const dateFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const hourFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: TIME_ZONE,
  hour: "2-digit",
  hour12: false,
});
const offsetFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: TIME_ZONE,
  timeZoneName: "shortOffset",
});

function dateString(date: Date): string {
  const parts = dateFormatter.formatToParts(date);
  const year = parts.find((part) => part.type === "year")?.value;
  const month = parts.find((part) => part.type === "month")?.value;
  const day = parts.find((part) => part.type === "day")?.value;
  if (!year || !month || !day) {
    throw new Error("Could not determine WMATA service date.");
  }
  return `${year}-${month}-${day}`;
}

function shiftDate(date: string, days: number): string {
  const shifted = new Date(`${date}T12:00:00Z`);
  shifted.setUTCDate(shifted.getUTCDate() + days);
  return shifted.toISOString().slice(0, 10);
}

function localHour(date: Date): number {
  const parts = hourFormatter.formatToParts(date);
  return Number(parts.find((part) => part.type === "hour")?.value || 0) % 24;
}

export function currentServiceDate(date = new Date()): string {
  const today = dateString(date);
  return localHour(date) < 5 ? shiftDate(today, -1) : today;
}

function timezoneOffsetMinutes(date: Date): number {
  const parts = offsetFormatter.formatToParts(date);
  const offset =
    parts.find((part) => part.type === "timeZoneName")?.value || "GMT";
  const match = offset.match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/);
  if (!match) return 0;
  const minutes = Number(match[2]) * 60 + Number(match[3] || 0);
  return match[1] === "-" ? -minutes : minutes;
}

export function serviceMidnight(serviceDate: string): Date {
  const utcGuess = new Date(`${serviceDate}T00:00:00Z`);
  return new Date(
    utcGuess.getTime() - timezoneOffsetMinutes(utcGuess) * 60_000,
  );
}

export function activeServices(
  calendarRows: CsvRow[],
  exceptionRows: CsvRow[],
  serviceDate: string,
): Set<string> {
  const date = new Date(`${serviceDate}T12:00:00Z`);
  const weekday = [
    "sunday",
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "friday",
    "saturday",
  ][date.getUTCDay()];
  const compactDate = serviceDate.replaceAll("-", "");
  const active = new Set<string>();

  for (const row of calendarRows) {
    if (
      row.start_date <= compactDate &&
      row.end_date >= compactDate &&
      row[weekday] === "1"
    ) {
      active.add(row.service_id);
    }
  }
  for (const row of exceptionRows) {
    if (row.date !== compactDate) continue;
    if (row.exception_type === "1") active.add(row.service_id);
    if (row.exception_type === "2") active.delete(row.service_id);
  }
  return active;
}
function publicStationCode(row: CsvRow): string {
  return (row.stop_code || row.stop_id).replace(/^STN_/i, "");
}

export function stationsByStop(stations: GtfsStation[]) {
  const result = new Map<string, GtfsStation>();
  for (const station of stations) {
    result.set(station.id, station);
    for (const id of station.stopIds) result.set(id, station);
  }
  return result;
}

export function routesAtStations(
  stationByStopId: Map<string, GtfsStation>,
  patterns: Iterable<Pick<StaticTrip, "route" | "routeId" | "stopPattern">>,
) {
  const routes = new Map<string, Set<string>>();
  for (const pattern of patterns) {
    for (const stopId of pattern.stopPattern) {
      const station = stationByStopId.get(stopId);
      if (!station) continue;
      const ids = routes.get(station.id) ?? new Set<string>();
      ids.add(pattern.route);
      ids.add(pattern.routeId);
      routes.set(station.id, ids);
    }
  }
  return new Map([...routes].map(([id, values]) => [id, [...values]]));
}

export function parseSchedule(
  read: (filename: string) => string,
  serviceDate?: string,
) {
  const stops = [...parseCsv(read("stops.txt"))];
  const tripsRows = [...parseCsv(read("trips.txt"))];
  const routesRows = [...parseCsv(read("routes.txt"))];
  const calendarRows = [...parseCsv(read("calendar.txt"))];
  const exceptionRows = [...parseCsv(read("calendar_dates.txt"))];
  const activeServiceIds =
    serviceDate && (calendarRows.length || exceptionRows.length)
      ? activeServices(calendarRows, exceptionRows, serviceDate)
      : new Set(tripsRows.map((row) => row.service_id));
  const routeById = new Map(
    routesRows.map((row) => [
      row.route_id,
      row.route_short_name || row.route_long_name || row.route_id,
    ]),
  );
  const stopById = new Map(stops.map((stop) => [stop.stop_id, stop]));
  const stationRows = stops.filter((stop) => stop.location_type === "1");
  const stations: GtfsStation[] = [];

  for (const station of stationRows) {
    const stopIds = stops
      .filter((stop) => stop.parent_station === station.stop_id)
      .map((stop) => stop.stop_id);
    stations.push({
      id: station.stop_id,
      code: publicStationCode(station),
      name: station.stop_name,
      stopIds: stopIds.length > 0 ? stopIds : [station.stop_id],
    });
  }

  if (stations.length === 0) {
    const grouped = new Map<string, CsvRow[]>();
    for (const stop of stops) {
      const key = stop.parent_station || stop.stop_name || stop.stop_id;
      grouped.set(key, [...(grouped.get(key) || []), stop]);
    }
    for (const [id, group] of grouped) {
      const first = group[0];
      stations.push({
        id,
        code: publicStationCode(first),
        name: first.stop_name || id,
        stopIds: group.map((stop) => stop.stop_id),
      });
    }
  }

  const stopTimesByTrip = new Map<string, StaticStopTime[]>();
  for (const row of parseCsv(read("stop_times.txt"))) {
    const arrivalSeconds = parseSeconds(row.arrival_time);
    const departureSeconds = parseSeconds(
      row.departure_time || row.arrival_time,
    );
    if (arrivalSeconds === null || departureSeconds === null) continue;
    const stopSequence = Number(row.stop_sequence);
    const stopTime = {
      stopId: row.stop_id,
      arrivalSeconds,
      departureSeconds,
      stopSequence: Number.isFinite(stopSequence) ? stopSequence : 0,
    };
    const times = stopTimesByTrip.get(row.trip_id);
    if (times) times.push(stopTime);
    else stopTimesByTrip.set(row.trip_id, [stopTime]);
  }

  const trips = tripsRows
    .filter((row) => activeServiceIds.has(row.service_id))
    .map((row) => ({
      tripId: row.trip_id,
      routeId: row.route_id,
      route: routeById.get(row.route_id) || row.route_id,
      destination: row.trip_headsign || "",
      directionId: row.direction_id || null,
      serviceId: row.service_id,
      stopTimes: (stopTimesByTrip.get(row.trip_id) || []).sort(
        (left, right) => left.stopSequence - right.stopSequence,
      ),
    }))
    .filter((trip) => trip.stopTimes.length > 0)
    .map((trip) => ({
      ...trip,
      stopPattern: trip.stopTimes.map((time) => time.stopId),
    }));

  const knownStopIds = new Set(stations.flatMap((station) => station.stopIds));
  const filteredTrips = trips.filter((trip) =>
    trip.stopTimes.some((stopTime) => knownStopIds.has(stopTime.stopId)),
  );
  return {
    loadedAt: new Date().toISOString(),
    stations: stations
      .filter((station) =>
        station.stopIds.some((stopId) => stopById.has(stopId)),
      )
      .sort((left, right) => left.name.localeCompare(right.name)),
    trips: filteredTrips,
    activeServiceIds,
    calendarRows,
    exceptionRows,
    calendarFileUsed: calendarRows.length > 0,
    calendarDatesFileUsed: exceptionRows.length > 0,
    stationByStopId: stationsByStop(stations),
  };
}

function resolveStation(
  stations: GtfsStation[],
  query: string,
): GtfsStation | null {
  const normalized = query.trim().toLocaleLowerCase();
  const withoutParentheses = normalized.replace(/\s*\([^)]*\)\s*$/, "").trim();
  return (
    stations.find(
      (station) =>
        station.code.toLocaleLowerCase() === normalized ||
        station.id.toLocaleLowerCase() === normalized ||
        station.name.toLocaleLowerCase() === withoutParentheses,
    ) ||
    stations.find(
      (station) =>
        station.name.toLocaleLowerCase().includes(withoutParentheses) ||
        station.code.toLocaleLowerCase().includes(normalized),
    ) ||
    null
  );
}

export function requireStation(
  stations: GtfsStation[],
  query: string,
): GtfsStation {
  const station = resolveStation(stations, query);
  if (!station)
    throw new StationNotFoundError(
      `Station "${query}" was not found. Use a station name or station code.`,
    );
  return station;
}

export class StationNotFoundError extends Error {}

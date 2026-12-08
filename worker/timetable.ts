import {
  type GtfsStation,
  type StaticFeed,
  serviceMidnight,
} from "@/lib/gtfs/static";

export function timetable(station: GtfsStation, feed: StaticFeed) {
  const midnight = serviceMidnight(feed.serviceDate).getTime();
  const departures = feed.trips
    .flatMap((trip) =>
      trip.stopTimes.map((time) => ({
        tripId: trip.tripId,
        route: trip.route,
        destination: trip.destination,
        departureTime: new Date(
          midnight + time.departureSeconds * 1000,
        ).toISOString(),
      })),
    )
    .sort((a, b) => a.departureTime.localeCompare(b.departureTime));
  return {
    station: { id: station.id, code: station.code, name: station.name },
    serviceDate: feed.serviceDate,
    loadedAt: feed.loadedAt,
    departures,
  };
}

const escape = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
const localTime = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  hour: "numeric",
  minute: "2-digit",
});

export function timetablePage(
  data: ReturnType<typeof timetable>,
  stations: GtfsStation[],
) {
  const now = new Date().toISOString();
  const upcoming = data.departures.filter((row) => row.departureTime >= now);
  const rows = (upcoming.length ? upcoming : data.departures).slice(0, 20);
  const options = stations
    .map(
      (s) =>
        `<option value="${escape(s.id)}"${s.id === data.station.id ? " selected" : ""}>${escape(s.name)}</option>`,
    )
    .join("");
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(data.station.name)} · Metrorail timetable</title>
<style>html{color-scheme:light dark;font:100%/1.5 Helvetica,Arial,sans-serif}main{max-width:50rem;margin:3rem auto;padding:0 1rem}h1{line-height:1.1}select,button{font:inherit}table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:.4rem;border-bottom:1px solid GrayText}nav{margin-top:1rem}a{color:LinkText}</style></head>
<body><main><form><label>Station <select name="station">${options}</select></label> <button>Show timetable</button></form><h1>${escape(data.station.name)}</h1>
<p>WMATA scheduled departures · ${escape(data.serviceDate)} · Eastern time</p>
<table><thead><tr><th>Time</th><th>Line</th><th>Destination</th></tr></thead><tbody>${rows.map((row) => `<tr><td>${localTime.format(new Date(row.departureTime))}</td><td>${escape(row.route)}</td><td>${escape(row.destination)}</td></tr>`).join("")}</tbody></table>
${!rows.length ? "<p>No scheduled departures for this service date.</p>" : !upcoming.length ? "<p>Service has ended. Showing the first departures from this service day.</p>" : ""}
<nav><a href="/api/schedule?station=${encodeURIComponent(data.station.id)}">Full timetable JSON</a> · <a href="/api/arrivals?station=${encodeURIComponent(data.station.id)}">Live arrivals JSON</a> · <a href="/api/stations">Station list JSON</a></nav></main></body></html>`,
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "public, max-age=30",
      },
    },
  );
}

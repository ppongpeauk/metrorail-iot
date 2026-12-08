# Metrorail IOT

A faithful recreation of the real WMATA passenger information screens found throughout Metro stations, powered by the same real-time data they use.

This is an independent project and is not affiliated with or endorsed by WMATA.

## Try it

Visit [metrorail.live](https://metrorail.live), or open a station directly using its WMATA station code:

* `/` opens Metro Center (`C01`)
* `/D03` opens L’Enfant Plaza
* Use the map-pin button to choose another station

Use the gear button to switch between display styles. The controls reappear when you move or tap near the bottom-right corner.

## Run locally

You’ll need [Bun](https://bun.sh/) and a WMATA developer API key.

```bash
bun install
cp .env.example .env.local
```

Add your WMATA API key to `.env.local`:

```env
WMATA_API_KEY=your-api-key
```

`WMATA_API_KEY` is the only required environment variable. Optional Redis and OpenAI-compatible alert-formatting settings are documented in `.env.example`.

Start the development server:

```bash
bun run dev
```

Then open http://localhost:3000.

## Cloudflare Worker

[Open the deployed timetable](https://metrorail-live.ppkl.workers.dev/) to browse the WMATA static schedule. The Worker also serves the display's existing `/api/stations`, `/api/arrivals?station=C01`, and `/api/alerts?station=C01` endpoints. Use `/api/schedule?station=C01` for the full service-day timetable. Live arrivals require realtime evidence.

The Worker checks the WMATA rail archive every six hours. It skips identical snapshots and publishes a new KV index after all station shards have been written. Each timetable request loads at most one four-station shard in normal operation. The alert formatter caches successful results in the same namespace. The Next.js server continues to use its local feed caches and optional Redis connection by default.

To redeploy to the configured Cloudflare account, authenticate the project CLI with `bun run cf auth login`, then run:

```sh
bun run worker:deploy
```

The deploy command installs the configured WMATA and optional OpenAI settings as encrypted Worker secrets. To initialize an empty namespace immediately, run `bun run worker:seed` with the same WMATA configuration. Subsequent refreshes run on Cloudflare.

For a Next.js display backed by the Worker, set `METRORAIL_WORKER_ORIGIN=https://metrorail-live.ppkl.workers.dev` before starting development or building for production.

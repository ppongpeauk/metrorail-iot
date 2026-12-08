import { bindings, defineConfig, defineWorker, triggers } from "cf/config";

export const worker = defineWorker({
  name: "metrorail-live",
  entrypoint: "./index.ts",
  compatibilityDate: "2026-12-08",
  compatibilityFlags: ["nodejs_compat"],
  workersDev: true,
  env: {
    TRANSIT: bindings.kv({ id: "f544a20951194e5e8b336e543f926a28" }),
    WMATA_API_KEY: bindings.secret(),
    ...(process.env.OPENAI_API_KEY
      ? { OPENAI_API_KEY: bindings.secret() }
      : {}),
    ...(process.env.OPENAI_BASE_URL
      ? { OPENAI_BASE_URL: bindings.secret() }
      : {}),
    ...(process.env.OPENAI_MODEL ? { OPENAI_MODEL: bindings.secret() } : {}),
    ...Object.fromEntries(
      [
        "WMATA_GTFS_STATIC_URL",
        "WMATA_GTFS_TRIP_UPDATES_URL",
        "WMATA_GTFS_VEHICLE_POSITIONS_URL",
        "WMATA_GTFS_ALERTS_URL",
      ]
        .filter((name) => process.env[name])
        .map((name) => [name, bindings.secret()]),
    ),
  },
  triggers: [triggers.scheduled({ schedule: "17 */6 * * *" })],
  observability: {
    enabled: true,
    headSamplingRate: 0.01,
    traces: { enabled: true, headSamplingRate: 0.01 },
  },
});

export default defineConfig({
  accountId: "a4be415f3130a4e56be6b2f8b9ec7439",
  worker,
});

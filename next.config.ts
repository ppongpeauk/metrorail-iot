import type { NextConfig } from "next";

const origin = process.env.METRORAIL_WORKER_ORIGIN;
const config: NextConfig = origin
  ? {
      async rewrites() {
        const backend = new URL(origin).origin;
        return {
          beforeFiles: ["stations", "alerts", "arrivals"].map((resource) => ({
            source: `/api/${resource}`,
            destination: `${backend}/api/${resource}`,
          })),
          afterFiles: [],
          fallback: [],
        };
      },
    }
  : {};
export default config;

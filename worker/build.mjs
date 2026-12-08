import {
  getWorkerBundleDir,
  writeRootConfig,
  writeWorkerConfig,
} from "@cloudflare/build-output-utils";
import { WorkerConfigSchema } from "@cloudflare/config";
import config from "./cloudflare.config.ts";

const root = import.meta.dirname;
const result = await Bun.build({
  entrypoints: [`${root}/index.ts`],
  outdir: getWorkerBundleDir(root),
  naming: "index.js",
  target: "browser",
  format: "esm",
  external: ["node:*", "cloudflare:*"],
  minify: true,
  define: { "process.env.NODE_ENV": '"production"' },
});
if (!result.success)
  throw new AggregateError(result.logs, "Worker bundle failed");
await writeWorkerConfig({
  root,
  config: WorkerConfigSchema.parse(config.worker),
  manifest: {
    type: "complete",
    mainModule: "index.js",
    modules: { "index.js": { type: "esm" } },
  },
});
await writeRootConfig({
  root,
  settings: { accountId: config.accountId },
  buildContext: { isPreview: false, mode: "production" },
});

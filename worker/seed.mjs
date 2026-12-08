import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import config from "./cloudflare.config.ts";
import { refreshSchedule } from "./schedule.ts";

// One-time bootstrap uses the same publisher as the six-hour Cron Trigger.
const dir = await mkdtemp(join(tmpdir(), "metrorail-schedule-"));
const namespace = config.worker.env.TRANSIT.id;
async function kvCommand(command, args) {
  const proc = Bun.spawn(
    ["cf", "kv", "keys", command, "--namespace-id", namespace, ...args],
    {
      cwd: import.meta.dirname,
      env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: config.accountId },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code) throw new Error(`Cloudflare KV ${command} failed: ${err || out}`);
  return out;
}
try {
  await refreshSchedule({
    async get(key) {
      const result = await kvCommand("bulk-get", [
        "--keys",
        key,
        "--type",
        "json",
      ]);
      return JSON.parse(result).values[key];
    },
    async put(key, value, options) {
      const path = join(dir, crypto.randomUUID());
      await writeFile(path, value);
      const args = [key, "--file", path];
      if (options) args.push("--expiration-ttl", String(options.expirationTtl));
      await kvCommand("put", args);
    },
  });
} finally {
  await rm(dir, { recursive: true, force: true });
}

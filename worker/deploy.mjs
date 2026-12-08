import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { worker } from "./cloudflare.config.ts";

// Limit the secrets file to bindings explicitly declared for this Worker.
const secrets = Object.fromEntries(
  Object.entries(worker.env)
    .filter(([name, binding]) => binding.type === "secret" && process.env[name])
    .map(([name]) => [name, process.env[name]]),
);
const dir = await mkdtemp(join(tmpdir(), "metrorail-deploy-"));
try {
  const args = ["cf", "deploy", "--prebuilt"];
  if (Object.keys(secrets).length) {
    const path = join(dir, "secrets.json");
    await writeFile(path, JSON.stringify(secrets), { mode: 0o600 });
    args.push("--secrets-file", path);
  }
  const deploy = Bun.spawn(args, {
    cwd: import.meta.dirname,
    stdout: "inherit",
    stderr: "inherit",
  });
  process.exitCode = await deploy.exited;
} finally {
  await rm(dir, { recursive: true, force: true });
}

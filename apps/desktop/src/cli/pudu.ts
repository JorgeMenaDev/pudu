#!/usr/bin/env bun
// The agent CLI, run from source: `bun run pudu <command>` at the repo root.
// See `bun run pudu help`.
import { spawnExec } from "./media.ts";
import { EXIT, runCli } from "./run.ts";

const controller = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    // A second Ctrl+C leaves at once, without waiting for ffmpeg to finish.
    if (controller.signal.aborted) process.exit(EXIT.cancelled);
    controller.abort();
  });
}

process.exitCode = await runCli({
  argv: process.argv.slice(2),
  env: process.env,
  platform: process.platform,
  exec: spawnExec,
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  signal: controller.signal,
  sleep: (ms, signal) =>
    new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
    }),
});
process.exit();

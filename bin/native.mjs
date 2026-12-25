#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const target = `${process.platform}-${process.arch}`;
const suffix = process.platform === "win32" ? ".exe" : "";
const binary = fileURLToPath(new URL(`./native/awb-${target}${suffix}`, import.meta.url));
const result = spawnSync(binary, process.argv.slice(2), { stdio: "inherit" });
if (result.error) {
  console.error(`awb: cannot run bundled Rust executable for ${target} (${result.error.code}). Check platform support and reinstall @onsager/awb.`);
  process.exitCode = 1;
} else if (result.signal) {
  process.kill(process.pid, result.signal);
} else {
  process.exitCode = result.status;
}

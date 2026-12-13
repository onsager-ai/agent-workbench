import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runPolicyHook } from "../../skills/orchestrate-harnesses/scripts/policy-hook.mjs";

const root = path.dirname(process.cwd());
if (!process.permission || process.permission.has("child") ||
    !path.basename(root).startsWith("awb-policy-replay-")) process.exit(2);

// The hook reasons about file names, including probes of ancestors and absolute
// arguments. Within the synthetic filesystem, paths outside the temp root are
// absent. The permissions flag separately limits writes and child processes.
function localRead(read, absent) {
  return (file, ...args) => {
    if (typeof file === "number") {
      if (file === 0) return read(file, ...args);
      throw new Error("unexpected file descriptor");
    }
    const name = path.resolve(file instanceof URL ? fileURLToPath(file) : file);
    const relative = path.relative(root, name);
    if (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative)) {
      return read(name, ...args);
    }
    if (absent === false) return false;
    if (absent === undefined && args[0]?.throwIfNoEntry === false) return undefined;
    throw Object.assign(new Error("path absent from synthetic filesystem"), { code: "ENOENT" });
  };
}

for (const method of ["accessSync", "lstatSync", "openSync", "readdirSync", "readFileSync", "readlinkSync", "statSync"]) {
  fs[method] = localRead(fs[method]);
}
fs.existsSync = localRead(fs.existsSync, false);
const nativeRealpath = fs.realpathSync.native;
fs.realpathSync = localRead(fs.realpathSync);
fs.realpathSync.native = localRead(nativeRealpath);

let lookupUnavailable = false;
const offlineLookup = () => {
  lookupUnavailable = true;
  throw new Error("external lookup unavailable in synthetic context");
};
childProcess.spawnSync = offlineLookup;
globalThis.fetch = offlineLookup;
syncBuiltinESMExports();

let evaluationFailed = false;
await runPolicyHook(() => { evaluationFailed = true; });
process.exitCode = lookupUnavailable ? 3 : evaluationFailed ? 2 : 0;

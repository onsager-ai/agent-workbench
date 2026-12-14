import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

const { spawnSync } = childProcess;
childProcess.spawnSync = (command, args, options) => {
  if (command === "git") return spawnSync(process.execPath, [process.env.AWB_TEST_GIT_SCRIPT, ...args], options);
  return spawnSync(command, args, options);
};
syncBuiltinESMExports();

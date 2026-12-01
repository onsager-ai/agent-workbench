import { fileURLToPath } from "node:url";

export const opsHelp = "Usage: awb ops thermal <command> [arguments]";
export const runOnceHelp = "Usage: awb ops run-once <job-id>";
const thermalHelp = `Usage: awb ops thermal <command>

Commands:
  now                           Check CPU package temperature and recheck near the limit
  gate [--max-seconds N] -- CMD  Run a command with thermal limits
  status                        Show sensor and logger status
  install                       Enable the optional user logger
  uninstall                     Remove the user logger and retain logs`;
const helpFlags = ["help", "--help", "-h"];
const thermal = fileURLToPath(new URL("./thermal", import.meta.url));

export function isRunOnceHelp(arg) {
  return arg === "--help" || arg === "-h";
}

export function runOps([group, command, ...args], home) {
  if (group === undefined || helpFlags.includes(group)) {
    console.log(opsHelp);
    return 0;
  }
  if (group === "run-once") {
    if (isRunOnceHelp(command)) {
      console.log(runOnceHelp);
      return 0;
    }
    if (process.platform !== "linux") {
      console.error("awb ops run-once requires Linux with user systemd and an enforced cgroup v2 CPU quota. Use CI or an authorized Linux host.");
      return 69;
    }
  }
  if (group !== "thermal") {
    console.error(`awb ops: unknown operation '${group}'\n${opsHelp}`);
    return 64;
  }
  if (command === undefined || helpFlags.includes(command)) {
    console.log(thermalHelp);
    return 0;
  }
  if (!["now", "gate", "status", "install", "uninstall"].includes(command)) {
    console.error(`awb ops thermal: unknown command '${command}'\n${thermalHelp}`);
    return 64;
  }
  if (process.platform !== "linux") {
    console.error("awb ops thermal requires Linux sensor interfaces such as /sys/class/hwmon, flock, setsid, and systemd for the optional logger. Use CI or an authorized Linux host.");
    return 69;
  }
  // Replace Node so signals and the command's exit status go directly to the guard.
  process.execve("/bin/sh", ["/bin/sh", thermal, command, ...args], { ...process.env, HOME: home });
}

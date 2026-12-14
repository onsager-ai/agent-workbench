import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PREFIX = "// Agent Workbench managed OpenCode plugin sha256=";
const digest = (source) => createHash("sha256").update(source).digest("hex");

function manage(command, reviewer) {
  const config = process.env.OPENCODE_CONFIG_DIR ||
    path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "opencode");
  if (!path.isAbsolute(config)) throw new Error("OpenCode's config directory must be absolute.");
  const directory = path.join(config, "plugins");
  const target = path.join(directory, "agent-workbench-policy.ts");
  const existing = fs.lstatSync(target, { throwIfNoEntry: false });
  let current;
  if (existing) {
    if (existing.isFile() && existing.size <= 16 * 1024) {
      current = fs.readFileSync(target, "utf8");
      const newline = current.indexOf("\n");
      if (current.slice(0, newline) !== PREFIX + digest(current.slice(newline + 1))) current = undefined;
    }
    if (current === undefined) throw new Error(`Existing file is foreign or edited. Left it in place at ${target}`);
  }

  if (command === "uninstall") {
    if (existing) fs.unlinkSync(target);
    return target;
  }

  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 20)) throw new Error("Node 22.20 or newer is required.");
  const hook = fs.realpathSync(fileURLToPath(new URL("./policy-hook.mjs", import.meta.url)));
  const template = fs.readFileSync(new URL("./opencode-policy.ts", import.meta.url), "utf8");
  const settings = { node: fs.realpathSync(process.execPath), hook, reviewer };
  const source = `${template}\nexport default definePolicy(${JSON.stringify(settings)});\n`;
  const generated = `${PREFIX}${digest(source)}\n${source}`;
  if (current === generated) return target;
  if (existing) throw new Error(`A different AWB plugin is installed. Uninstall it before reinstalling at ${target}`);

  fs.mkdirSync(directory, { recursive: true });
  const temporary = path.join(directory, `.awb-${randomUUID()}.tmp`);
  fs.writeFileSync(temporary, generated, { flag: "wx", mode: 0o600 });
  try {
    // Publish a complete file without overwriting an entry created by another installer.
    fs.linkSync(temporary, target);
  } finally {
    fs.unlinkSync(temporary);
  }
  return target;
}

const [command, ...options] = process.argv.slice(2);
const reviewer = command === "install" && options.length === 1 && options[0] === "--reviewer";
try {
  if (command === "--help" && !options.length) {
    console.log("Usage: node opencode-policy-install.mjs install [--reviewer] | uninstall");
  } else if (["install", "uninstall"].includes(command) && (!options.length || reviewer)) {
    const target = manage(command, reviewer);
    console.log(`OpenCode AWB plugin ${command === "install" ? "installed" : "removed"} at ${target}`);
  } else {
    throw new Error("Usage: node opencode-policy-install.mjs install [--reviewer] | uninstall");
  }
} catch (error) {
  console.error(`agent-workbench: ${error.message}`);
  process.exitCode = 1;
}

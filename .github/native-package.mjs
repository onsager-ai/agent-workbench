import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { prependPath } from "../tests/fixtures/executables.mjs";

const [command, ...args] = process.argv.slice(2);

function fail(message) {
  throw new Error(message);
}

function run(file, argv, options = {}) {
  const result = spawnSync(file, argv, { encoding: "utf8", ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    fail(`${file} ${argv.join(" ")} exited ${result.status}:\n${result.stdout}${result.stderr}`);
  }
  return result.stdout;
}

function platform(target) {
  const values = {
    "x86_64-unknown-linux-gnu": ["linux", "x64", "linux-x64", ""],
    "aarch64-unknown-linux-gnu": ["linux", "arm64", "linux-arm64", ""],
    "x86_64-apple-darwin": ["darwin", "x64", "darwin-x64", ""],
    "aarch64-apple-darwin": ["darwin", "arm64", "darwin-arm64", ""],
    "x86_64-pc-windows-msvc": ["win32", "x64", "win32-x64", ".exe"],
  }[target];
  if (!values) fail(`unsupported native target: ${target}`);
  return values;
}

function packageVersion() {
  return JSON.parse(fs.readFileSync("package.json", "utf8")).version;
}

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function copyPublicData(destination) {
  const tracked = new Set(run("git", ["ls-files", "-z", "--", "skills", "crates/resources/catalog.json"]).split("\0"));
  const skills = fs.readFileSync("crates/install/public-skills.txt", "utf8").trimEnd().split(/\r?\n/);
  const sources = [...skills.map((name) => `skills/${name}`), "crates/resources/catalog.json"];
  for (const source of sources) {
    if (!tracked.has(source) || !/\.(md|json|ya?ml|toml)$/i.test(source)
      || source.split("/").some((part) => part.startsWith(".") || ["scripts", "vendor", "node_modules", "target"].includes(part))) {
      fail(`invalid public data entry: ${source}`);
    }
    const entry = fs.lstatSync(source);
    if (!entry.isFile() || (entry.mode & 0o111) !== 0) fail(`expected non-executable public data file: ${source}`);
    const relative = source.startsWith("skills/")
      ? path.join("share", "awb", source)
      : path.join("share", "awb", "resources", path.basename(source));
    const target = path.join(destination, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
    fs.chmodSync(target, 0o644);
    assert.deepEqual(fs.readFileSync(target), fs.readFileSync(source), `content changed: ${source}`);
  }
}

function build(target, binary, destination) {
  const [npmOs, npmCpu, name, extension] = platform(target);
  const version = packageVersion();
  const expectedBinary = path.join("target", target, "release", `awb${extension}`);
  if (path.resolve(binary) !== path.resolve(expectedBinary)) {
    fail(`binary must be the CI Cargo output ${expectedBinary}`);
  }
  if (!fs.existsSync(binary) || !fs.statSync(binary).isFile()) fail(`missing CI binary: ${binary}`);
  if (fs.existsSync(destination) && fs.readdirSync(destination).length !== 0) {
    fail(`staging directory must be empty: ${destination}`);
  }
  fs.mkdirSync(destination, { recursive: true });
  const executable = path.join(destination, "bin", `awb${extension}`);
  fs.mkdirSync(path.dirname(executable), { recursive: true });
  fs.copyFileSync(binary, executable);
  fs.chmodSync(executable, 0o755);
  assert.deepEqual(fs.readFileSync(executable), fs.readFileSync(binary), "native executable bytes changed");
  copyPublicData(destination);
  const manifest = {
    name: `@onsager/awb-${name}`,
    version,
    description: "Native Agent Workbench CLI for this platform",
    license: "MIT",
    awbRelease: {
      source: "onsager-ai/agent-workbench",
      publicCommit: run("git", ["rev-parse", "HEAD"]).trim(),
    },
    os: [npmOs],
    cpu: [npmCpu],
    bin: { awb: `bin/awb${extension}`, "agent-workbench": `bin/awb${extension}` },
    files: ["bin/", "share/"],
  };
  fs.writeFileSync(path.join(destination, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  verify(destination, { target, binary });
}

function verify(directory, { target, binary } = {}) {
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, "package.json"), "utf8"));
  const [npmOs, npmCpu, name, extension] = platform(target);
  assert.equal(manifest.name, `@onsager/awb-${name}`);
  assert.equal(manifest.version, packageVersion());
  assert.equal(manifest.awbRelease.source, "onsager-ai/agent-workbench");
  assert.equal(manifest.awbRelease.publicCommit, run("git", ["rev-parse", "HEAD"]).trim());
  assert.ok(fs.existsSync(path.join(directory, "share", "awb", "resources", "catalog.json")));
  assert.deepEqual(manifest.os, [npmOs]);
  assert.deepEqual(manifest.cpu, [npmCpu]);
  assert.deepEqual(manifest.bin, { awb: `bin/awb${extension}`, "agent-workbench": `bin/awb${extension}` });
  assert.deepEqual(fs.readdirSync(directory).sort(), ["bin", "package.json", "share"]);
  const executable = path.join(directory, "bin", `awb${extension}`);
  if (binary) assert.deepEqual(fs.readFileSync(executable), fs.readFileSync(binary), "packed executable differs from Cargo output");
  for (const relative of walk(directory)) {
    assert.ok(!/(^|\/)(scripts|node_modules|target|\.git)(\/|$)/.test(relative), `forbidden directory in package: ${relative}`);
    assert.ok(!/\.(mjs|cjs|js|py|sh|ps1|pem|key|p12|pfx|secret)$/i.test(relative), `forbidden file in package: ${relative}`);
  }
  return sha256(executable);
}

function pack(target, directory, output) {
  verify(directory, { target });
  if (fs.existsSync(output) && fs.readdirSync(output).length !== 0) {
    fail(`pack directory must be empty: ${output}`);
  }
  fs.mkdirSync(output, { recursive: true });
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const result = run(npm, ["pack", "--json", "--pack-destination", output, directory], { shell: process.platform === "win32" });
  const report = JSON.parse(result)[0];
  const expected = walk(directory).sort();
  assert.deepEqual(report.files.map((file) => file.path).sort(), expected, "npm pack contents differ from the staged package");
  const executable = `bin/awb${platform(target)[3]}`;
  const packedExecutable = report.files.find((file) => file.path === executable);
  assert.ok(packedExecutable, "npm pack omitted the executable");
  if (process.platform !== "win32") {
    assert.equal(packedExecutable.mode & 0o777, 0o755, "native upgrades require an executable with mode 0755");
  }
  const tarball = path.join(output, report.filename);
  const stableTarball = path.join(output, "awb-native-package.tgz");
  fs.renameSync(tarball, stableTarball);
  return stableTarball;
}

function walk(root, relative = "") {
  const current = path.join(root, relative);
  return fs.readdirSync(current, { withFileTypes: true }).flatMap((entry) => {
    const next = path.join(relative, entry.name);
    return entry.isDirectory() ? walk(root, next) : [next.replaceAll(path.sep, "/")];
  });
}

function exercise(tarball, target, packageDirectory) {
  assert.equal(process.platform, platform(target)[0], `runner platform does not match ${target}`);
  assert.equal(process.arch, platform(target)[1], `runner architecture does not match ${target}`);
  const binaryName = `awb${platform(target)[3]}`;
  const expectedBinary = path.join(packageDirectory, "bin", binaryName);
  const expectedHash = sha256(expectedBinary);
  const expectedVersion = packageVersion();
  // Match the installer's canonical home when setting AWB_HOME through macOS's /var alias.
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "awb-native-npm-")));
  const home = path.join(temp, "home");
  const cache = path.join(temp, "npm-cache");
  const prefix = path.join(temp, "global-prefix");
  const npmrc = path.join(temp, "npmrc");
  fs.mkdirSync(home);
  fs.mkdirSync(cache);
  fs.writeFileSync(npmrc, "");
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(home, "AppData", "Local"),
    npm_config_cache: cache,
    npm_config_userconfig: npmrc,
    npm_config_update_notifier: "false",
  };
  for (const key of ["AWB_HOME", "AGENT_WORKBENCH_STATE_HOME", "XDG_STATE_HOME", "XDG_CONFIG_HOME", "T3CODE_HOME"]) {
    delete env[key];
  }
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  run(npm, ["install", "--global", "--prefix", prefix, "--offline", "--ignore-scripts", "--no-audit", "--no-fund", tarball], { env, shell: process.platform === "win32" });
  const root = run(npm, ["root", "--global", "--prefix", prefix], { env, shell: process.platform === "win32" }).trim();
  const installedBinary = path.join(root, "@onsager", `awb-${platform(target)[2]}`, "bin", binaryName);
  assert.equal(sha256(installedBinary), expectedHash, "npm-installed executable differs from the CI Cargo output");
  const commandPath = (name) => process.platform === "win32"
    ? path.join(prefix, `${name}.cmd`)
    : path.join(prefix, "bin", name);
  for (const alias of ["awb", "agent-workbench"]) {
    const globalCommand = commandPath(alias);
    assert.ok(fs.existsSync(globalCommand), `npm did not link ${alias}`);
    const version = run(globalCommand, ["--version"], { env, shell: process.platform === "win32" }).trim();
    assert.equal(version, expectedVersion, `${alias} --version returned the wrong package version`);
    assert.match(run(globalCommand, ["--help"], { env, shell: process.platform === "win32" }), /Usage:/, `${alias} --help did not print help`);
    const onceVersion = run(npm, ["exec", "--yes", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", "--package", tarball, "--", alias, "--version"], { env, shell: process.platform === "win32" }).trim();
    assert.equal(onceVersion, expectedVersion, `one-shot ${alias} --version returned the wrong package version`);
    assert.match(run(npm, ["exec", "--yes", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", "--package", tarball, "--", alias, "--help"], { env, shell: process.platform === "win32" }), /Usage:/, `one-shot ${alias} --help did not print help`);
  }
  for (const relative of [".agents", ".codex", ".claude", ".local/state/agent-workbench"]) {
    assert.ok(!fs.existsSync(path.join(home, relative)), `package installation or help wrote ${relative}`);
  }

  const platformEnv = { ...env };
  prependPath(platformEnv, path.dirname(commandPath("awb")));
  const installed = (...args) => run(commandPath("awb"), args, {
    cwd: temp, env: platformEnv, shell: process.platform === "win32",
  });
  installed("setup");
  const hooks = path.join(home, ".codex", "hooks.json");
  const config = path.join(home, ".codex", "config.toml");
  const original = [sha256(hooks), sha256(config)];
  // Naming the default config directory explicitly must reuse the same installation.
  platformEnv.AWB_HOME = path.join(home, ".awb");
  fs.mkdirSync(platformEnv.AWB_HOME, { recursive: true });
  installed("setup");
  installed("update");
  for (const relative of [".codex", ".agents", ".local"]) {
    assert.ok(!fs.existsSync(path.join(platformEnv.AWB_HOME, relative)), `setup treated AWB_HOME as a user home: ${relative}`);
  }
  assert.deepEqual([sha256(hooks), sha256(config)], original, "repeat setup or update changed Codex registrations");
  const status = JSON.parse(installed("status", "--json"));
  assert.equal(status.setup_state, "applied");
  assert.equal(status.runtime.package_version, expectedVersion);
  assert.ok(Object.keys(status.codex_trust).length > 0);
  assert.ok(Object.values(status.codex_trust).every((value) => value === "trusted"));
  assert.ok(!fs.existsSync(path.join(home, ".local", "bin", binaryName)), "global setup installed a second executable");
  installed("uninstall");
  assert.equal(installed("--version").trim(), expectedVersion, "uninstall removed the npm executable");

  const onceHome = path.join(temp, "one shot 用户");
  fs.mkdirSync(onceHome);
  const onceEnv = { ...env, HOME: onceHome, USERPROFILE: onceHome };
  run(npm, ["exec", "--yes", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", "--package", tarball, "--", "awb", "setup"], {
    cwd: temp, env: onceEnv, shell: process.platform === "win32",
  });
  fs.rmSync(cache, { recursive: true, force: true });
  const durable = path.join(onceHome, ".local", "bin", binaryName);
  assert.equal(sha256(durable), expectedHash, "one-shot setup did not retain the verified native executable");
  const afterCacheRemoval = JSON.parse(run(durable, ["status", "--json"], { cwd: temp, env: onceEnv }));
  assert.equal(afterCacheRemoval.setup_state, "applied");
  fs.rmSync(temp, { recursive: true, force: true });
}

if (command === "build" && args.length === 3) build(args[0], args[1], args[2]);
else if (command === "verify" && args.length === 2) process.stdout.write(`${verify(args[1], { target: args[0] })}\n`);
else if (command === "pack" && args.length === 3) process.stdout.write(`${pack(args[0], args[1], args[2])}\n`);
else if (command === "exercise" && args.length === 3) exercise(args[1], args[0], args[2]);
else fail("usage: native-package.mjs build <rust-target> <cargo-binary> <empty-destination> | verify <rust-target> <package-dir> | pack <rust-target> <package-dir> <empty-output-dir> | exercise <rust-target> <npm-tarball> <package-dir>");

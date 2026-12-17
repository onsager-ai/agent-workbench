import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Conflict, inspect, isRelativeTo, LIMIT, present, workbenchStateDir } from "./cli.mjs";
import { sha256 } from "./launchers.mjs";

const encode = (value) => Buffer.from(JSON.stringify(value));
const modeOf = (info) => info.mode & 0o7777;
const absent = ["absent"];
const equal = isDeepStrictEqual;

export const upgradeDirectory = (home) => path.join(workbenchStateDir(home), "upgrade");
export const pendingUpgrade = (home) => path.join(upgradeDirectory(home), "pending.json");

export function assertUpgradeComplete(home) {
  if (fs.lstatSync(pendingUpgrade(home), { throwIfNoEntry: false })) {
    throw new Conflict("an operator upgrade needs recovery; run the bootstrap package's awb upgrade --recover");
  }
}

function syncDirectory(directory) {
  const fd = fs.openSync(directory, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

// flock inherits the open file description. The Node process holds the lock until it
// closes the descriptor, including while it is waiting for the operator's answer.
export function lockUpgrade(home) {
  const root = upgradeDirectory(home);
  if (!present(path.dirname(root))) throw new Conflict("operator upgrade requires an existing applied installation");
  inspect(root, home, { directory: true });
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  if (modeOf(fs.lstatSync(root)) !== 0o700) throw new Conflict(`upgrade state must be private (0700): ${root}`);
  syncDirectory(path.dirname(root));
  const file = path.join(root, "lock");
  inspect(file, home);
  const fd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | fs.constants.O_RDWR, 0o600);
  const result = spawnSync("flock", ["-n", "3"], { stdio: ["ignore", "ignore", "pipe", fd] });
  if (result.status !== 0) {
    fs.closeSync(fd);
    throw new Conflict(result.error ? `operator upgrade requires flock: ${result.error.message}` :
      "another operator upgrade holds the lock");
  }
  return () => fs.closeSync(fd);
}

export function entryIdentity(file, home) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  inspect(file, home, { link: true, directory: info?.isDirectory() });
  if (!info) return absent;
  if (info.isSymbolicLink()) return ["link", fs.readlinkSync(file)];
  if (info.isDirectory()) {
    const children = fs.readdirSync(file).sort().map((name) => [name, entryIdentity(path.join(file, name), home)]);
    return ["directory", sha256(encode(children)), modeOf(info)];
  }
  return ["file", sha256(fs.readFileSync(file)), modeOf(info)];
}

function writeUpgradeFile(file, data, mode) {
  const fd = fs.openSync(file, "wx", 0o600);
  try {
    fs.writeFileSync(fd, data);
    fs.fchmodSync(fd, mode);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

function makeOutput(file, [kind, value, mode]) {
  if (kind === "file") writeUpgradeFile(file, value, mode);
  else if (kind === "link") fs.symlinkSync(value, file);
}

function missingParent(file, home, device) {
  let top;
  let directory = path.dirname(file);
  while (!present(directory)) {
    top = directory;
    directory = path.dirname(directory);
  }
  inspect(directory, home, { directory: true });
  if (fs.statSync(directory).dev !== device) throw new Conflict(`upgrade targets must share a filesystem with the journal: ${file}`);
  return top;
}

function targetPath(home, relative) {
  const target = path.resolve(home, relative);
  if (path.relative(home, target) !== relative || !relative || relative.includes("\0") || !isRelativeTo(target, home) ||
      isRelativeTo(target, upgradeDirectory(home))) {
    throw new Conflict(`invalid upgrade journal target: ${relative}`);
  }
  return target;
}

// Each live entry is an atomic rename/link/unlink. A previously absent subtree is one
// entry so recovery can distinguish a complete publication from a subsequent edit.
export function prepareUpgrade(home, work, plans) {
  const entries = [];
  const newDirectories = new Map();
  const device = fs.statSync(work).dev;
  for (const [file, desired] of plans) {
    const relative = path.relative(home, file);
    targetPath(home, relative);
    const before = entryIdentity(file, home);
    if (before[0] === "directory") throw new Conflict(`upgrade expected a file or link: ${file}`);
    const [kind, value, mode] = desired;
    const after = kind === "file" ? [kind, sha256(value), mode] : kind === "link" ? [kind, value] : absent;
    if (equal(before, after)) continue;
    const missing = missingParent(file, home, device);
    if (missing) {
      let output = newDirectories.get(missing);
      if (!output) {
        output = path.join(work, `new-${entries.length}`);
        fs.mkdirSync(output, { mode: 0o700 });
        newDirectories.set(missing, output);
        entries.push({ target: path.relative(home, missing), before: absent, after: null });
      }
      const staged = path.join(output, path.relative(missing, file));
      fs.mkdirSync(path.dirname(staged), { recursive: true, mode: 0o700 });
      makeOutput(staged, desired);
    } else {
      if (kind !== "absent") makeOutput(path.join(work, `new-${entries.length}`), desired);
      entries.push({ target: relative, before, after });
    }
  }
  for (const entry of entries) {
    if (entry.after !== null) continue;
    const output = newDirectories.get(path.join(home, entry.target));
    entry.after = entryIdentity(output, home);
    syncTree(output);
  }
  return entries;
}

function syncTree(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) syncTree(path.join(directory, entry.name));
  }
  syncDirectory(directory);
}

function assertEntry(file, expected, home) {
  if (!equal(entryIdentity(file, home), expected)) throw new Conflict(`entry changed: ${file}`);
}

function backupName(work, index) { return path.join(work, `prior-${index}`); }

function verifyBackup(work, index, before, home) {
  if (before[0] === "file") {
    const backup = backupName(work, index);
    assertEntry(backup, ["file", before[1], 0o600], home);
  }
}

function publish(file, from, before, after, home) {
  assertEntry(file, before, home);
  if (after[0] === "absent") fs.unlinkSync(file);
  else if (before[0] === "absent" && after[0] !== "directory") fs.linkSync(from, file);
  else {
    fs.renameSync(from, file);
    syncDirectory(path.dirname(from));
  }
  syncDirectory(path.dirname(file));
  assertEntry(file, after, home);
}

function clearPending(home) {
  fs.unlinkSync(pendingUpgrade(home));
  syncDirectory(upgradeDirectory(home));
}

export function activateUpgrade(home, work, entries, verify) {
  const pending = pendingUpgrade(home);
  const journal = { version: 1, work: path.basename(work), entries };
  for (const [index, { target, before, after }] of entries.entries()) {
    const file = targetPath(home, target);
    assertEntry(file, before, home);
    if (before[0] === "file") writeUpgradeFile(backupName(work, index), fs.readFileSync(file), 0o600);
    verifyBackup(work, index, before, home);
    assertEntry(path.join(work, `new-${index}`), after, home);
  }
  const data = encode(journal);
  if (data.length > LIMIT) throw new Conflict("upgrade journal exceeds the recovery size limit");
  const staged = path.join(work, "journal.json");
  writeUpgradeFile(staged, data, 0o600);
  syncDirectory(work);
  verify();
  fs.linkSync(staged, pending);
  syncDirectory(path.dirname(pending));
  if (!fs.readFileSync(pending).equals(data)) throw new Conflict(`could not verify pending upgrade record: ${pending}`);
  for (const [index, { target, before, after }] of entries.entries()) {
    publish(targetPath(home, target), path.join(work, `new-${index}`), before, after, home);
  }
  for (const { target, after } of entries) assertEntry(targetPath(home, target), after, home);
  clearPending(home);
}

function validIdentity(entry, kinds) {
  if (!Array.isArray(entry) || !kinds.includes(entry[0])) return false;
  const [kind, value, mode] = entry;
  if (kind === "absent") return entry.length === 1;
  if (kind === "link") return entry.length === 2 && typeof value === "string" && !value.includes("\0");
  return entry.length === 3 && /^[a-f0-9]{64}$/.test(value) && Number.isInteger(mode) && mode >= 0 && mode <= 0o7777;
}

function readJournal(home) {
  const pending = pendingUpgrade(home);
  inspect(pending, home);
  if (modeOf(fs.statSync(pending)) !== 0o600) throw new Conflict(`unsafe pending upgrade record: ${pending}`);
  let journal;
  try { journal = JSON.parse(fs.readFileSync(pending, "utf8")); }
  catch { throw new Conflict(`invalid pending upgrade record: ${pending}`); }
  const { version, work, entries } = journal ?? {};
  if (version !== 1 || typeof work !== "string" || !/^work-[a-zA-Z0-9]+$/.test(work) ||
      !Array.isArray(entries) || !entries.length || entries.some((entry) => !entry || typeof entry.target !== "string" ||
        !validIdentity(entry.before, ["absent", "file", "link"]) ||
        !validIdentity(entry.after, ["absent", "file", "link", "directory"]) ||
        (entry.after[0] === "directory" && entry.before[0] !== "absent")) ||
      new Set(entries.map(({ target }) => target)).size !== entries.length) {
    throw new Conflict(`invalid pending upgrade record: ${pending}`);
  }
  const directory = path.join(upgradeDirectory(home), work);
  inspect(directory, home, { directory: true });
  if (modeOf(fs.statSync(directory)) !== 0o700) throw new Conflict(`unsafe upgrade backups: ${directory}`);
  for (const { target } of entries) targetPath(home, target);
  return { work: directory, entries };
}

export function recoverUpgrade(home) {
  if (!fs.lstatSync(pendingUpgrade(home), { throwIfNoEntry: false })) return false;
  const { work, entries } = readJournal(home);
  for (const [index, { before }] of entries.entries()) verifyBackup(work, index, before, home);
  const failures = [];
  for (const [index, { target, before, after }] of [...entries.entries()].reverse()) {
    const file = targetPath(home, target);
    try {
      const current = entryIdentity(file, home);
      if (equal(current, before)) continue;
      if (!equal(current, after)) {
        failures.push(`foreign edit retained at ${file}`);
        continue;
      }
      const scratch = path.join(work, `restore-${index}-${randomUUID()}`);
      if (after[0] === "directory") {
        assertEntry(file, after, home);
        fs.renameSync(file, scratch);
        syncDirectory(work);
        syncDirectory(path.dirname(file));
      } else {
        makeOutput(scratch, before[0] === "file" ? ["file", fs.readFileSync(backupName(work, index)), before[2]] : before);
        publish(file, scratch, after, before, home);
      }
    } catch (error) { failures.push(error.message); }
  }
  if (failures.length) throw new Conflict(`upgrade recovery blocked. Backups retained at ${work}\n${failures.join("\n")}`);
  for (const { target, before } of entries) assertEntry(targetPath(home, target), before, home);
  clearPending(home);
  fs.rmSync(work, { recursive: true });
  return true;
}

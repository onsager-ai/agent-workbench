import fs from "node:fs";
import path from "node:path";
import { parseDocument } from "../vendor/yaml/index.js";
import { LIMIT } from "./cli.mjs";

const states = ["invalid", "expired", "scope-mismatched", "exhausted", "active"];
const required = ["id", "rule", "host", "approval", "uses", "expires_at"];
const allowed = new Set([...required, "thread"]);
const record = (value) => value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
const matches = (value, pattern) => typeof value === "string" && value === value.trim() && pattern.test(value);
const safeId = (value) => matches(value, /^[a-z0-9][a-z0-9-]{0,63}$/) && !/^(?:aux|con|nul|prn|com[1-9]|lpt[1-9])$/.test(value);
const hostLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const utcTime = /^(\d{4}-\d\d-\d\d)[Tt](\d\d:\d\d:\d\d)(?:\.(\d+))?(?:[Zz]|\+00:00)$/;
const githubApproval = /^https:\/\/github\.com\/(?!\.{1,2}\/)[A-Za-z0-9._-]+\/(?!\.{1,2}\/)[A-Za-z0-9._-]+\/(?:pull|issues)\/[1-9][0-9]*(?:#(?:issuecomment|pullrequestreview)-[1-9][0-9]*)?$/;
const t3Approval = /^t3-thread:\/\/v2\/(?:[A-Za-z0-9._:-]|%[0-9A-Fa-f]{2})+\/(?:[A-Za-z0-9._:-]|%[0-9A-Fa-f]{2})+$/;

// UTC leap-second dates published by the IERS (Bulletin C).
const leapSecondDates = new Set([
  "1972-06-30", "1972-12-31", "1973-12-31", "1974-12-31", "1975-12-31", "1976-12-31", "1977-12-31",
  "1978-12-31", "1979-12-31", "1981-06-30", "1982-06-30", "1983-06-30", "1985-06-30", "1987-12-31",
  "1989-12-31", "1990-12-31", "1992-06-30", "1993-06-30", "1994-06-30", "1995-12-31", "1997-06-30",
  "1998-12-31", "2005-12-31", "2008-12-31", "2012-06-30", "2015-06-30", "2016-12-31",
]);

function isApprovalLink(value) {
  return matches(value, githubApproval) || matches(value, t3Approval);
}

function expiryTime(value) {
  if (!matches(value, utcTime)) return NaN;
  const [, date, time, fraction = ""] = utcTime.exec(value);
  if (time === "23:59:60" && leapSecondDates.has(date)) {
    // Date's clock skips the leap second. Midnight is the first tick after it.
    return Date.parse(`${date}T23:59:59Z`) + 1000;
  }
  const wholeSecond = `${date}T${time}.000Z`;
  const seconds = Date.parse(wholeSecond);
  if (!Number.isFinite(seconds) || new Date(seconds).toISOString() !== wholeSecond) return NaN;
  const milliseconds = Number(fraction.slice(0, 3).padEnd(3, "0"));
  // Round up only when the expiry falls between two representable clock ticks.
  return seconds + milliseconds + (/[1-9]/.test(fraction.slice(3)) ? 1 : 0);
}

function localStat(target) {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function readConfig(file) {
  const before = localStat(file);
  if (!before) return null;
  if (!before.isFile() || before.size > LIMIT) throw new Error("expected a regular exceptions.yml within the file size limit");
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(file, O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0));
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size > LIMIT) {
      throw new Error("exceptions.yml changed while opening");
    }
    const content = Buffer.alloc(opened.size + 1);
    let length = 0;
    while (length < content.length) {
      const bytes = fs.readSync(fd, content, length, content.length - length, length);
      if (!bytes) break;
      length += bytes;
    }
    if (length !== opened.size) throw new Error("exceptions.yml changed while reading");
    return content.subarray(0, length).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function claimedSlots(stateDirectory, id) {
  // Inspect every component that AWB owns. A missing claim tree starts at zero.
  let directory = stateDirectory;
  for (const part of ["", "exception-claims", "v1", id]) {
    directory = path.join(directory, part);
    const entry = localStat(directory);
    if (!entry) return 0;
    if (!entry.isDirectory()) throw new Error("expected a claim directory");
  }
  const slots = fs.readdirSync(directory, { withFileTypes: true });
  if (slots.some((slot) => !slot.isDirectory() || !matches(slot.name, /^[1-9]\d*$/))) throw new Error("invalid claim slot");
  return slots.length;
}

/** Read local status for exceptions against the caller's effective rules and scope. */
export function readPolicyExceptions(file, { rules, stateDirectory, host, thread, now = Date.now() }) {
  let entries;
  try {
    const source = readConfig(file);
    if (source === null) return undefined;
    const document = parseDocument(source, { intAsBigInt: true });
    if (document.errors.length || document.warnings.length) throw new Error("invalid exceptions.yml YAML");
    const config = document.toJS();
    if (!record(config) || Object.keys(config).length !== 2 ||
        config.version !== 1n || !Array.isArray(config.exceptions)) {
      throw new Error("expected version 1 and an exceptions list");
    }
    entries = config.exceptions;
  } catch (error) {
    return [{ status: "invalid", reason: error.code ? "cannot read exceptions.yml" : error.message }];
  }

  const ruleIds = new Set(rules.map(({ id }) => id));
  const seen = new Set();
  const duplicates = new Set();
  for (const entry of entries) {
    if (!safeId(entry?.id)) continue;
    if (seen.has(entry.id)) duplicates.add(entry.id);
    seen.add(entry.id);
  }
  const rows = entries.map((entry, index) => {
    const location = { entry: index + 1, ...(safeId(entry?.id) ? { id: entry.id } : {}) };
    const invalid = (reason) => ({ ...location, status: "invalid", reason });
    if (!record(entry) || required.some((field) => !Object.hasOwn(entry, field)) ||
        Object.keys(entry).some((field) => !allowed.has(field))) return invalid("invalid exception fields");
    const { id, rule, host: scopeHost, thread: scopeThread, approval, uses, expires_at } = entry;
    if (!safeId(id) || duplicates.has(id)) return invalid("unsafe or duplicate ID");
    if (!ruleIds.has(rule)) return invalid("unknown rule ID");
    if (typeof scopeHost !== "string" || scopeHost.length > 253 ||
        !scopeHost.split(".").every((label) => matches(label, hostLabel)) ||
        (Object.hasOwn(entry, "thread") && !matches(scopeThread, /^[^\s\x00-\x1f\x7f]+$/))) {
      return invalid("invalid host or thread scope");
    }
    if (!isApprovalLink(approval)) return invalid("invalid approval link");
    if (typeof uses !== "bigint" || uses <= 0n || uses > BigInt(Number.MAX_SAFE_INTEGER)) {
      return invalid("uses must be a positive safe integer");
    }
    const expiry = expiryTime(expires_at);
    if (!Number.isFinite(expiry)) return invalid("expires_at must be an RFC 3339 UTC timestamp");
    let claimed;
    try {
      claimed = claimedSlots(stateDirectory, id);
    } catch {
      return invalid("unreadable exception claims");
    }
    const remaining = Math.max(0, Number(uses) - claimed);
    let status = "active";
    let reason;
    if (expiry <= now) status = "expired";
    else if (scopeHost !== host) status = "scope-mismatched";
    else if (scopeThread !== undefined && scopeThread !== thread) {
      status = "scope-mismatched";
      if (thread === undefined) reason = "no thread context";
    } else if (!remaining) status = "exhausted";
    return { ...location, rule, host: scopeHost, thread: scopeThread, expires_at, remaining_uses: remaining, status,
      ...(reason ? { reason } : {}) };
  });
  return rows.sort((a, b) => states.indexOf(a.status) - states.indexOf(b.status));
}

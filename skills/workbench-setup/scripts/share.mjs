import { createHash, createHmac, randomUUID } from "node:crypto";
import { constants, lstatSync, realpathSync } from "node:fs";
import { link, lstat, mkdir, mkdtemp, open, realpath, rm, stat as statPath } from "node:fs/promises";
import path from "node:path";

const MAX_BYTES = 50_000_000;
const EXPIRY_SECONDS = 15 * 60;
const REGION = "auto";
const SERVICE_SCOPE = "s3/aws4_request";
const SCOPE = `${REGION}/${SERVICE_SCOPE}`;
const ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const SHA256 = /^[a-f0-9]{64}$/i;
const HASH_HEADER = "x-amz-meta-sha256";
export const shareHelp = `Usage: awb share put <file>
       awb share get <url|id> [--out <path>]

Transfer up to 50,000,000 bytes through a configured private R2 bucket.
Requires ~/.config/agent-workbench/share.json with mode 0600 in a directory with mode 0700.`;

class ShareError extends Error {}

export const shareConfigPath = (home) => path.join(home, ".config", "agent-workbench", "share.json");

export function shareDownloadRoot(home, allowMissing = false) {
  try {
    if (!path.isAbsolute(home)) throw new Error();
    let directory = realpathSync.native(home);
    if (!lstatSync(directory).isDirectory()) throw new Error();
    for (const part of [".local", "share", "agent-workbench", "share"]) {
      directory = path.join(directory, part);
      const entry = lstatSync(directory, { throwIfNoEntry: !allowMissing });
      if (entry && !entry.isDirectory()) throw new Error();
    }
    return directory;
  } catch {
    throw new ShareError("expected a share directory under ~/.local/share/agent-workbench/ without symlinks");
  }
}

async function readConfig(home) {
  try {
    const filename = shareConfigPath(home);
    const directory = path.dirname(filename);
    const parent = await lstat(directory);
    if (!parent.isDirectory() || (parent.mode & 0o7777) !== 0o700 || parent.uid !== process.geteuid()) {
      throw new Error();
    }
    const file = await open(filename,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || (stat.mode & 0o7777) !== 0o600 || stat.uid !== process.geteuid()) {
        throw new Error();
      }
      const config = JSON.parse(await file.readFile("utf8"));
      const { endpoint, bucket, accessKeyId, secretAccessKey } = config;
      if (![endpoint, bucket, accessKeyId, secretAccessKey].every((value) =>
        typeof value === "string" && value.trim().length > 0)) throw new Error();
      if (!/^https:\/\/[a-f0-9]{32}(?:\.(?:eu|fedramp))?\.r2\.cloudflarestorage\.com\/?$/.test(endpoint) ||
          !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) || !/^[a-zA-Z0-9]+$/.test(accessKeyId)) {
        throw new Error();
      }
      return { origin: new URL(endpoint).origin, bucket, accessKeyId, secretAccessKey, stat };
    } finally {
      await file.close();
    }
  } catch {
    throw new ShareError("expected a valid ~/.config/agent-workbench/share.json with mode 0600 in a directory with mode 0700, both owned by the current user");
  }
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function hmac(key, value) {
  return createHmac("sha256", key).update(value).digest();
}

function timestamp(now) {
  return now.toISOString().replace(/[:-]|\.\d{3}/g, "");
}

function signature(config, date, canonical, region = REGION) {
  const day = date.slice(0, 8);
  const scope = `${day}/${region}/${SERVICE_SCOPE}`;
  const message = `AWS4-HMAC-SHA256\n${date}\n${scope}\n${sha256(canonical)}`;
  const key = hmac(hmac(hmac(hmac(`AWS4${config.secretAccessKey}`, day), region), "s3"), "aws4_request");
  return hmac(key, message).toString("hex");
}

function queryString(params) {
  // All keys here are unique. SigV4 sorts the RFC 3986-encoded keys.
  return Object.keys(params).sort().map((key) =>
    `${key}=${encodeURIComponent(params[key]).replace(/[!'()*]/g, (char) =>
      `%${char.charCodeAt(0).toString(16).toUpperCase()}`)}`).join("&");
}

function signedHeaders(config, method, pathname, payloadHash, date) {
  const headers = {
    host: new URL(config.origin).host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": date,
    ...(method === "PUT" ? { [HASH_HEADER]: payloadHash } : {}),
  };
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((name) => `${name}:${headers[name]}\n`).join("");
  const signed = names.join(";");
  const canonical = [method, pathname, "", canonicalHeaders, signed, payloadHash].join("\n");
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${date.slice(0, 8)}/${SCOPE}, ` +
    `SignedHeaders=${signed}, Signature=${signature(config, date, canonical)}`;
  return headers;
}

export function presign(config, pathname, date, { region = REGION, expires = EXPIRY_SECONDS } = {}) {
  const query = queryString({
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${config.accessKeyId}/${date.slice(0, 8)}/${region}/${SERVICE_SCOPE}`,
    "X-Amz-Date": date,
    "X-Amz-Expires": expires,
    "X-Amz-SignedHeaders": "host",
  });
  const canonical = ["GET", pathname, query, `host:${new URL(config.origin).host}\n`, "host", "UNSIGNED-PAYLOAD"].join("\n");
  return `${config.origin}${pathname}?${query}&X-Amz-Signature=${signature(config, date, canonical, region)}`;
}

function downloadTarget(config, source) {
  const prefix = `/${config.bucket}/`;
  if (ID.test(source)) return { id: source, pathname: prefix + source };
  // Check the literal origin and path before URL parsing can normalize either.
  if (source.startsWith(config.origin + prefix) && !/[\s#]/.test(source)) {
    const url = new URL(source);
    const id = url.pathname.slice(prefix.length);
    const queryStart = source.indexOf("?");
    const query = url.searchParams;
    const date = query.get("X-Amz-Date");
    const expires = query.get("X-Amz-Expires") ?? "";
    const credential = query.get("X-Amz-Credential")?.split("/");
    if (ID.test(id) && queryStart === config.origin.length + prefix.length + id.length &&
        source.slice(0, queryStart) === config.origin + prefix + id && query.size === 6 &&
        query.get("X-Amz-Algorithm") === "AWS4-HMAC-SHA256" && query.get("X-Amz-SignedHeaders") === "host" &&
        /^\d{8}T\d{6}Z$/.test(date ?? "") && /^[1-9]\d{0,5}$/.test(expires) && Number(expires) <= 604800 &&
        credential?.[0] && credential.slice(1).join("/") === `${date.slice(0, 8)}/${SCOPE}` &&
        SHA256.test(query.get("X-Amz-Signature") ?? "")) return { id, url: url.href };
  }
  throw new ShareError("expected a share ID or a presigned GET URL for the configured R2 bucket");
}

async function readContents(stream) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.byteLength;
    if (size > MAX_BYTES) throw new ShareError("file exceeds the 50,000,000-byte limit");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function readUpload(filename, home, configStat) {
  try {
    const resolved = path.resolve(filename);
    const parent = await realpath(path.dirname(resolved));
    const file = await open(path.join(parent, path.basename(resolved)),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile()) throw new Error();
      const source = path.join(parent, path.basename(resolved));
      const credentials = [configStat];
      for (const candidate of [
        path.join(process.env.CODEX_HOME || path.join(home, ".codex"), "auth.json"),
        path.join(process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"), ".credentials.json"),
        path.join(process.env.GH_CONFIG_DIR || path.join(home, ".config", "gh"), "hosts.yml"),
        path.join(home, ".aws", "credentials"),
      ]) {
        const entry = await statPath(candidate).catch(() => undefined);
        if (entry) credentials.push(entry);
      }
      const ssh = path.join(home, ".ssh");
      const sshRoot = await realpath(ssh).catch(() => ssh);
      if (credentials.some((entry) => stat.dev === entry.dev && stat.ino === entry.ino) ||
          resolved.startsWith(ssh + path.sep) || source.startsWith(sshRoot + path.sep)) {
        throw new ShareError("upload source is a credential file");
      }
      if (stat.size > MAX_BYTES) throw new ShareError("file exceeds the 50,000,000-byte limit");
      return await readContents(file.createReadStream({ autoClose: false, end: MAX_BYTES }));
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error instanceof ShareError) throw error;
    throw new ShareError("upload source must be a readable regular file and cannot be a symlink");
  }
}

async function request(fetch, url, options) {
  let response;
  try {
    response = await fetch(url, { ...options, redirect: "manual" });
  } catch {
    throw new ShareError("R2 request failed");
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    throw new ShareError(`R2 rejected the request (HTTP ${response.status})`);
  }
  return response;
}

function isTrustedDestination(filename, trusted) {
  // A missing protected basename cannot be canonicalized by realpath on macOS.
  if (process.platform === "darwin") {
    filename = filename.normalize("NFC").toLowerCase();
    trusted = trusted.normalize("NFC").toLowerCase();
  }
  return filename === trusted || filename.startsWith(trusted + path.sep);
}

async function saveDownload(filename, content, home, explicit) {
  let directory;
  try {
    const parent = await realpath(path.dirname(filename));
    const target = path.join(parent, path.basename(filename));
    if (explicit) {
      const workspace = process.cwd();
      const configRoot = process.env.XDG_CONFIG_HOME || path.join(home, ".config");
      const stateRoot = process.env.AGENT_WORKBENCH_STATE_HOME || process.env.XDG_STATE_HOME || path.join(home, ".local", "state");
      const trustRoots = [
        path.join(home, ".agents"), path.join(home, ".ssh"), path.join(home, ".aws"),
        path.join(home, ".config", "agent-workbench"), path.join(configRoot, "agent-workbench"),
        path.join(home, ".local", "state", "agent-workbench"), path.join(stateRoot, "agent-workbench"),
        process.env.CODEX_HOME || path.join(home, ".codex"),
        process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"),
        path.join(process.env.T3CODE_HOME || path.join(home, ".t3"), "userdata"),
        path.join(workspace, ".agents", "hooks.json"), path.join(workspace, ".claude", "settings.json"),
        path.join(workspace, ".claude", "settings.local.json"), path.join(workspace, ".claude", "agents"),
      ];
      for (const trusted of trustRoots) {
        const resolved = await realpath(trusted).catch(async () => {
          const directory = path.dirname(trusted);
          return path.join(await realpath(directory).catch(() => directory), path.basename(trusted));
        });
        if (isTrustedDestination(filename, trusted) || isTrustedDestination(target, resolved)) {
          throw new ShareError("download destination is trusted configuration or state");
        }
      }
    }
    directory = await mkdtemp(path.join(parent, ".awb-share-"));
    const temporary = path.join(directory, "download");
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.chmod(0o600);
      await file.writeFile(content);
    } finally {
      await file.close();
    }
    // A hard link publishes the complete file and fails if anything occupies the destination.
    await link(temporary, target);
  } catch (error) {
    if (error instanceof ShareError) throw error;
    throw new ShareError("could not create download at an unoccupied path in an existing directory");
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}

export async function runShare(args, home, { fetch = globalThis.fetch, now = () => new Date() } = {}) {
  const [operation, source, out, destination] = args;
  if (!args.length || (args.length === 1 && ["help", "--help", "-h"].includes(operation)) ||
      (args.length === 2 && ["put", "get"].includes(operation) && ["--help", "-h"].includes(source))) {
    console.log(shareHelp);
    return 0;
  }
  if (!source || (operation !== "put" && operation !== "get") ||
      (args.length !== 2 && !(operation === "get" && args.length === 4 && out === "--out" && destination))) {
    console.error(shareHelp);
    return 2;
  }
  try {
    if (!constants.O_NOFOLLOW || !process.geteuid) throw new ShareError("share requires POSIX file permissions");
    const config = await readConfig(home);
    if (operation === "put") {
      const body = await readUpload(source, home, config.stat);
      const sha256sum = sha256(body);
      const id = randomUUID();
      const pathname = `/${config.bucket}/${id}`;
      const response = await request(fetch, config.origin + pathname, {
        method: "PUT", headers: signedHeaders(config, "PUT", pathname, sha256sum, timestamp(now())), body,
      });
      await response.body?.cancel().catch(() => {});
      console.log(JSON.stringify({ id, url: presign(config, pathname, timestamp(now())), sha256: sha256sum, size: body.length }));
    } else {
      const { id, url, pathname } = downloadTarget(config, source);
      const root = destination === undefined ? shareDownloadRoot(home, true) : undefined;
      const filename = root ? path.join(root, id) : path.resolve(destination);
      const response = await request(fetch, url ?? config.origin + pathname, {
        method: "GET",
        ...(url ? {} : { headers: signedHeaders(config, "GET", pathname, sha256(""), timestamp(now())) }),
      });
      const expected = response.headers.get(HASH_HEADER);
      const length = response.headers.get("content-length");
      if (!SHA256.test(expected ?? "") || !response.body || Number(length) > MAX_BYTES) {
        await response.body?.cancel().catch(() => {});
        throw new ShareError("R2 response is missing valid SHA-256 metadata or exceeds the 50,000,000-byte limit");
      }
      const body = await readContents(response.body);
      const sha256sum = sha256(body);
      if (sha256sum !== expected.toLowerCase()) throw new ShareError("download SHA-256 does not match R2 object metadata");
      if (root) {
        await mkdir(root, { recursive: true, mode: 0o700 });
        shareDownloadRoot(home);
      }
      await saveDownload(filename, body, home, destination !== undefined);
      console.log(JSON.stringify({ id, path: filename, sha256: sha256sum, size: body.length }));
    }
    return 0;
  } catch (error) {
    console.error(`awb share: ${error instanceof ShareError ? error.message : "transfer failed"}`);
    return 1;
  }
}

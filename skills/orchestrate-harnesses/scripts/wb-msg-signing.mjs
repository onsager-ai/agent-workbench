import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { topLevelT3Thread } from "./worker-context.mjs";

const MAX_PROMPT_LENGTH = 120_000;
const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_PEM_BYTES = 16 * 1024;
const HARNESSES = new Set(["claude", "codex", "antigravity"]);
const addressPart = (value) => typeof value === "string" && /^\S+$/u.test(value) && value.isWellFormed();

function readOwnedFile(file, maxBytes, parse) {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  if (typeof process.geteuid !== "function" || O_NOFOLLOW === undefined || O_NONBLOCK === undefined) return undefined;
  const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  let bytes;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o7777) !== 0o600 || stat.uid !== process.geteuid() ||
        stat.size === 0 || stat.size > maxBytes) return undefined;
    // Read at most one byte past the limit, even if the file grows after fstat.
    bytes = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = fs.readSync(fd, bytes, length, bytes.length - length, null);
      if (read === 0) return length > 0 ? parse(bytes.subarray(0, length)) : undefined;
      length += read;
    }
  } finally {
    bytes?.fill(0);
    fs.closeSync(fd);
  }
}

export async function shadowSignWbMsg(message, {
  stateDirectory, harness, sender, recipient, footerEnd, observeCaller,
}) {
  if (!HARNESSES.has(harness) || ![...sender, ...recipient].every(addressPart) || !message.isWellFormed()) return message;
  try {
    const config = readOwnedFile(path.join(stateDirectory, "wb-msg-signing.json"), MAX_CONFIG_BYTES, JSON.parse);
    if (config?.version !== 1 || config.enabled !== true || !Array.isArray(config.bindings)) return message;
    const [environment, thread] = sender;
    const matches = config.bindings.filter((binding) =>
      binding?.harness === harness && binding.environment === environment && binding.thread === thread);
    const [binding] = matches;
    if (matches.length !== 1 || typeof binding.key_file !== "string" || !path.isAbsolute(binding.key_file)) return message;

    const caller = await observeCaller();
    if (!topLevelT3Thread(caller) || caller.threadId !== thread) return message;
    const privateKey = readOwnedFile(binding.key_file, MAX_PEM_BYTES, crypto.createPrivateKey);
    if (privateKey?.type !== "private" || privateKey.asymmetricKeyType !== "ed25519") return message;
    const spki = crypto.createPublicKey(privateKey).export({ type: "spki", format: "der" });
    const kid = "ed25519-" + crypto.createHash("sha256").update(spki).digest("hex");
    const footer = `${message.slice(0, footerEnd)} sig_v=1 kid=${kid}`;
    // T3 trims outer whitespace when it decodes its prompt. Keep the interior text verbatim.
    const payload = ["awb-wb-msg/v1", ...recipient, footer.trimStart()].join("\n");
    const sig = crypto.sign(null, Buffer.from(payload, "utf8"), privateKey).toString("base64url");
    const signed = `${footer} sig=${sig}${message.slice(footerEnd)}`;
    return signed.trim().length <= MAX_PROMPT_LENGTH ? signed : message;
  } catch {
    // Shadow attribution must leave the stamped send available when any input is unavailable.
    return message;
  }
}

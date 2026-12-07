import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { topLevelT3Thread } from "./worker-context.mjs";

const MAX_PROMPT_LENGTH = 120_000;
const addressPart = (value) => typeof value === "string" && /^\S+$/u.test(value) && value.isWellFormed();

function readOwnedConfig(file) {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  if (typeof process.geteuid !== "function" || O_NOFOLLOW === undefined) return undefined;
  const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o7777) !== 0o600 || stat.uid !== process.geteuid()) return undefined;
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function readSigningKey(file) {
  const pem = readOwnedConfig(file);
  if (!pem) return undefined;
  try {
    return crypto.createPrivateKey(pem);
  } finally {
    pem.fill(0);
  }
}

export async function shadowSignWbMsg(message, {
  stateDirectory, harness, sender, recipient, footerEnd, observeCaller, readKey = readSigningKey,
}) {
  if (![...sender, ...recipient].every(addressPart) || !message.isWellFormed()) return message;
  try {
    const file = readOwnedConfig(path.join(stateDirectory, "wb-msg-signing.json"));
    if (!file) return message;
    const { enabled, bindings } = JSON.parse(file);
    if (enabled !== true || !Array.isArray(bindings)) return message;
    const [environment, thread] = sender;
    const matches = bindings.filter((binding) =>
      binding?.harness === harness && binding.environment === environment && binding.thread === thread);
    const [binding] = matches;
    if (matches.length !== 1 || typeof binding.key_file !== "string" || !path.isAbsolute(binding.key_file)) return message;

    const caller = await observeCaller();
    if (!topLevelT3Thread(caller) || caller.threadId !== thread) return message;
    const privateKey = readKey(binding.key_file);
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

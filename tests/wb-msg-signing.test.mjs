import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { shadowSignWbMsg } from "../skills/orchestrate-harnesses/scripts/wb-msg-signing.mjs";

const sender = ["source-env", "source-thread"];
const recipient = ["target-env", "target-thread"];
const stamped = " \tRésumé\r\n  second line\r\n\r\n-- WB_MSG from=source-env/source-thread kind=task " +
  "sent=2026-12-07T13:00Z id=e-thread:2 re=previous:1 eta=2026-12-07T14:00Z goal=example\n\n";
const binding = { harness: "claude", environment: sender[0], thread: sender[1] };
const manager = { threadId: sender[1], lineage: "object", relationshipType: "null" };
const posix = typeof process.geteuid === "function" && fs.constants.O_NOFOLLOW !== undefined;

function settings(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "awb-wb-msg-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const keyFile = path.join(directory, "key.pem");
  const config = path.join(directory, "wb-msg-signing.json");
  const localBinding = { ...binding, key_file: keyFile };
  return {
    keyFile,
    write: (enabled = true, bindings = [localBinding]) =>
      fs.writeFileSync(config, JSON.stringify({ enabled, bindings }), { mode: 0o600 }),
    options: {
      stateDirectory: directory, harness: binding.harness, sender, recipient,
      footerEnd: stamped.trimEnd().length, observeCaller: () => manager,
    },
  };
}

test("WB_MSG v1 signs the delivered UTF-8 text, all stamped fields, and the destination", { skip: !posix }, async (t) => {
  const { write, options, keyFile } = settings(t);
  write();
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const readKey = (file) => file === keyFile ? privateKey : undefined;
  const signed = await shadowSignWbMsg(stamped, { ...options, readKey });
  const spki = publicKey.export({ type: "spki", format: "der" });
  const kid = "ed25519-" + createHash("sha256").update(spki).digest("hex");
  const signature = signed.match(/ sig=([\w-]{86})\n\n$/)?.[1];
  assert.ok(signature);
  const text = `${stamped.trim()} sig_v=1 kid=${kid}`;
  assert.equal(signed, `${stamped.trimEnd()} sig_v=1 kid=${kid} sig=${signature}\n\n`);
  const verifies = (input) => verify(null, Buffer.from(input, "utf8"), publicKey, Buffer.from(signature, "base64url"));
  const payload = `awb-wb-msg/v1\ntarget-env\ntarget-thread\n${text}`;
  assert.equal(verifies(payload), true);
  for (const [original, changed] of [
    ["awb-wb-msg/v1", "ostrom-write-intent/v1"], ["target-env", "another-env"], ["target-thread", "another-thread"],
    ["Résumé", "Resume"], ["\r\n  second", "\n  second"], ["source-env", "another-source"],
    ["kind=task", "kind=result"], ["13:00Z", "13:01Z"], ["id=e-thread:2", "id=e-thread:3"],
    ["re=previous:1", "re=previous:2"], ["14:00Z", "14:01Z"], ["goal=example", "goal=other"],
    [kid, kid + "0"],
  ]) {
    assert.equal(verifies(payload.replace(original, changed)), false, original);
  }
  const oversized = "a".repeat(120_000 - stamped.trim().length) + stamped.trim();
  assert.equal(await shadowSignWbMsg(oversized, { ...options, footerEnd: oversized.length, readKey }), oversized);
});

test("WB_MSG shadow failures preserve the stamp byte for byte", { skip: !posix }, async (t) => {
  const { write, options, keyFile } = settings(t);
  const assertUnsigned = async (overrides = {}) => {
    let reads = 0;
    const readKey = () => { reads += 1; };
    assert.equal(await shadowSignWbMsg(stamped, { ...options, readKey, ...overrides }), stamped);
    assert.equal(reads, 0);
  };
  await assertUnsigned();
  write(false);
  await assertUnsigned();
  write();
  await assertUnsigned({ harness: "codex" });
  await assertUnsigned({ sender: ["another-env", sender[1]] });
  await assertUnsigned({ observeCaller: () => undefined });
  await assertUnsigned({ observeCaller: () => { throw new Error("observation unavailable"); } });
  await assertUnsigned({ observeCaller: () => ({ ...manager, threadId: "other" }) });
  await assertUnsigned({ observeCaller: () => ({ ...manager, relationshipType: "text" }) });
  const localBinding = { ...binding, key_file: keyFile };
  write(true, [localBinding, localBinding]);
  await assertUnsigned();
  write();
  assert.equal(await shadowSignWbMsg(stamped, options), stamped);
  fs.writeFileSync(keyFile, "invalid PEM", { mode: 0o600 });
  assert.equal(await shadowSignWbMsg(stamped, options), stamped);
});

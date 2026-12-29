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
const posix = typeof process.geteuid === "function" &&
  fs.constants.O_NOFOLLOW !== undefined && fs.constants.O_NONBLOCK !== undefined;

function settings(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "awb-wb-msg-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const keyFile = path.join(directory, "key.pem");
  const config = path.join(directory, "wb-msg-signing.json");
  const localBinding = { ...binding, key_file: keyFile };
  return {
    config,
    keyFile,
    write: (overrides = {}) => fs.writeFileSync(config,
      JSON.stringify({ version: 1, enabled: true, bindings: [localBinding], ...overrides }), { mode: 0o600 }),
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
  fs.writeFileSync(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const signed = await shadowSignWbMsg(stamped, options);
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
  assert.equal(await shadowSignWbMsg(oversized, { ...options, footerEnd: oversized.length }), oversized);
});

test("WB_MSG shadow failures preserve the stamp byte for byte", { skip: !posix }, async (t) => {
  const { write, options, keyFile } = settings(t);
  const { privateKey } = generateKeyPairSync("ed25519");
  fs.writeFileSync(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const assertUnsigned = async (overrides = {}) =>
    assert.equal(await shadowSignWbMsg(stamped, { ...options, ...overrides }), stamped);
  const localBinding = { ...binding, key_file: keyFile };
  await assertUnsigned();
  for (const config of [
    { enabled: false }, { version: undefined }, { version: 2 }, { version: "1" },
    { bindings: [localBinding, localBinding] }, { bindings: [{ ...localBinding, key_file: "relative.pem" }] },
  ]) {
    write(config);
    await assertUnsigned();
  }
  write({ bindings: [{ ...localBinding, harness: "unknown" }] });
  await assertUnsigned({ harness: "unknown" });
  write();
  await assertUnsigned({ harness: "codex" });
  await assertUnsigned({ sender: ["another-env", sender[1]] });
  await assertUnsigned({ observeCaller: () => undefined });
  await assertUnsigned({ observeCaller: () => { throw new Error("observation unavailable"); } });
  await assertUnsigned({ observeCaller: () => ({ ...manager, threadId: "other" }) });
  await assertUnsigned({ observeCaller: () => ({ ...manager, relationshipType: "text" }) });
});

test("WB_MSG rejects unsafe or invalid files with an exact stamp fallback", { skip: !posix }, async (t) => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pem = privateKey.export({ type: "pkcs8", format: "pem" });
  const ec = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" });
  for (const [kind, limit] of [["config", 64 * 1024], ["keyFile", 16 * 1024]]) {
    for (const shape of ["missing", "empty", "malformed", "oversized", "directory", "symlink", "wrong mode",
      ...(kind === "keyFile" ? ["public key", "wrong algorithm"] : [])]) {
      await t.test(`${kind}: ${shape}`, async (t) => {
        const fixture = settings(t);
        fixture.write();
        fs.writeFileSync(fixture.keyFile, pem, { mode: 0o600 });
        const file = fixture[kind];
        if (shape === "missing") fs.unlinkSync(file);
        if (shape === "empty") fs.truncateSync(file, 0);
        if (shape === "malformed") fs.writeFileSync(file, "invalid");
        if (shape === "oversized") {
          // Keep otherwise valid input that the parsers accept with trailing spaces.
          fs.appendFileSync(file, " ".repeat(limit));
        }
        if (shape === "directory" || shape === "symlink") {
          fs.renameSync(file, file + ".original");
          if (shape === "directory") fs.mkdirSync(file, { mode: 0o700 });
          else fs.symlinkSync(file + ".original", file);
        }
        if (shape === "wrong mode") fs.chmodSync(file, 0o640);
        if (shape === "public key") fs.writeFileSync(file, publicKey.export({ type: "spki", format: "pem" }));
        if (shape === "wrong algorithm") fs.writeFileSync(file, ec);
        assert.equal(await shadowSignWbMsg(stamped, fixture.options), stamped);
      });
    }
  }
});

test("WB_MSG config reads stay bounded after a file grows past the stat size", { skip: !posix }, async (t) => {
  const { config, keyFile, write, options } = settings(t);
  write();
  const { privateKey } = generateKeyPairSync("ed25519");
  fs.writeFileSync(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const statFile = fs.fstatSync;
  const stat = t.mock.method(fs, "fstatSync", (fd) => {
    const result = statFile(fd);
    fs.appendFileSync(config, " ".repeat(64 * 1024));
    return result;
  }, { times: 1 });
  assert.equal(await shadowSignWbMsg(stamped, options), stamped);
  assert.equal(stat.mock.callCount(), 1);
});

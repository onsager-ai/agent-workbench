import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { presign, runShare } from "../skills/workbench-setup/scripts/share.mjs";

const endpoint = "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com";
const bucket = "private-shares";
const accessKeyId = "FAKEACCESS";
const secretAccessKey = "fakeSecretForTests";
const id = "123e4567-e89b-42d3-a456-426614174000";
const now = () => new Date("2026-12-03T01:02:03Z");
const hash = (body) => createHash("sha256").update(body).digest("hex");
const payload = Buffer.from("private data\0");
const metadata = "x-amz-meta-sha256";
const posix = { skip: process.platform === "win32" };

function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "awb-share-test-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const config = path.join(home, ".config", "agent-workbench", "share.json");
  fs.mkdirSync(path.dirname(config), { recursive: true, mode: 0o700 });
  const writeConfig = (changes = {}) => fs.writeFileSync(config,
    JSON.stringify({ endpoint, bucket, accessKeyId, secretAccessKey, ...changes }), { mode: 0o600 });
  writeConfig();
  const stdout = t.mock.method(console, "log", () => {});
  const stderr = t.mock.method(console, "error", () => {});
  return {
    home, config, writeConfig,
    run: (args, fetch = () => assert.fail("unexpected fetch")) => runShare(args, home, { fetch, now }),
    result: () => JSON.parse(stdout.mock.calls.at(-1).arguments[0]),
    error: () => stderr.mock.calls.at(-1)?.arguments[0],
  };
}

test("GET presign matches the published Amazon S3 SigV4 example", () => {
  // https://docs.aws.amazon.com/AmazonS3/latest/developerguide/sigv4-query-string-auth.html
  const config = {
    origin: "https://examplebucket.s3.amazonaws.com",
    accessKeyId: "AKIAIOSFODNN7EXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  };
  assert.equal(presign(config, "/test.txt", "20130524T000000Z", { region: "us-east-1", expires: 86400 }),
    "https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256&" +
    "X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&" +
    "X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host&" +
    "X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404");
});

test("the transfer boundary refuses credential uploads and protected destinations", posix, async (t) => {
  const f = fixture(t);
  const alias = path.join(f.home, "upload.bin");
  fs.linkSync(f.config, alias);
  for (const source of [f.config, alias]) {
    assert.equal(await f.run(["put", source]), 1);
    assert.match(f.error(), /credential file/);
  }
  const trusted = path.join(f.home, ".local", "state", "agent-workbench");
  fs.mkdirSync(trusted, { recursive: true });
  const link = path.join(f.home, "transfer");
  fs.symlinkSync(trusted, link);
  for (const directory of [trusted, link]) {
    const destination = path.join(directory, "workers.json");
    assert.equal(await f.run(["get", id, "--out", destination], async () =>
      new Response(payload, { headers: { [metadata]: hash(payload) } })), 1);
    assert.match(f.error(), /trusted configuration or state/);
    assert.equal(fs.existsSync(destination), false);
  }
});

test("share refuses a symlinked SSH tree and workspace hook destinations", posix, async (t) => {
  const f = fixture(t);
  const ssh = path.join(f.home, ".ssh");
  const credentialRoot = path.join(f.home, "credentials");
  fs.mkdirSync(credentialRoot);
  fs.symlinkSync(credentialRoot, ssh);
  fs.writeFileSync(path.join(credentialRoot, "key"), payload);
  for (const directory of [ssh, credentialRoot]) {
    assert.equal(await f.run(["put", path.join(directory, "key")]), 1);
    assert.match(f.error(), /credential file/);
  }

  const workspace = path.join(f.home, "workspace");
  const hookDirectory = path.join(f.home, "workspace-hooks");
  fs.mkdirSync(hookDirectory);
  fs.mkdirSync(path.join(workspace, ".claude", "agents"), { recursive: true });
  fs.symlinkSync(hookDirectory, path.join(workspace, ".agents"));
  const cwd = process.cwd();
  process.chdir(workspace);
  try {
    const fetch = () => new Response(payload, { headers: { [metadata]: hash(payload) } });
    const protectedDestinations = [".agents/hooks.json", path.join(hookDirectory, "hooks.json"),
      ".claude/settings.json", ".claude/settings.local.json", ".claude/agents/new.md", path.join(credentialRoot, "new")];
    if (process.platform === "darwin") {
      protectedDestinations.push(".agents/Hooks.JSON", path.join(hookDirectory, "HOOKS.json"), ".claude/Settings.Local.JSON");
    }
    for (const destination of protectedDestinations) {
      assert.equal(await f.run(["get", id, "--out", destination], fetch), 1, destination);
      assert.match(f.error(), /trusted configuration or state/);
      assert.equal(fs.existsSync(destination), false);
    }
    for (const name of ["notes.md", "hooks.json.notes"]) {
      assert.equal(await f.run(["get", id, "--out", path.join(".agents", name)], fetch), 0, f.error());
      assert.deepEqual(fs.readFileSync(path.join(hookDirectory, name)), payload);
    }
  } finally {
    process.chdir(cwd);
  }
});

function verifySignature(canonical, signature) {
  const scope = "20261203/auto/s3/aws4_request";
  const key = scope.split("/").reduce((key, value) => createHmac("sha256", key).update(value).digest(),
    Buffer.from("AWS4" + secretAccessKey));
  const expected = createHmac("sha256", key)
    .update(["AWS4-HMAC-SHA256", "20261203T010203Z", scope, hash(canonical)].join("\n")).digest("hex");
  assert.equal(signature, expected);
}

test("share roundtrips via uploaded metadata and a host-only 15-minute presign", posix, async (t) => {
  const f = fixture(t);
  const source = path.join(f.home, "source file.bin");
  fs.writeFileSync(source, payload);
  const objects = new Map();
  const upload = async (url, options) => {
    const { host, pathname, search } = new URL(url);
    assert.equal(options.redirect, "manual");
    assert.equal(options.method, "PUT");
    assert.equal(host, new URL(endpoint).host);
    assert.equal(search, "");
    const headers = options.headers;
    assert.equal(headers[metadata], hash(payload));
    assert.equal(headers["x-amz-content-sha256"], hash(payload));
    assert.deepEqual(options.body, payload);
    const signed = "host;x-amz-content-sha256;x-amz-date;x-amz-meta-sha256";
    const expectedAuth = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/20261203/auto/s3/aws4_request, SignedHeaders=${signed}, Signature=`;
    assert.ok(headers.authorization.startsWith(expectedAuth));
    const canonicalHeaders = signed.split(";").map((name) => name + ":" + headers[name] + "\n").join("");
    verifySignature(["PUT", pathname, "", canonicalHeaders, signed, hash(payload)].join("\n"),
      headers.authorization.slice(expectedAuth.length));
    objects.set(url, { body: options.body, digest: headers[metadata] });
    return new Response(null);
  };
  assert.equal(await f.run(["put", source], upload), 0, f.error());
  const put = f.result();
  assert.match(put.id, /^[a-f0-9-]{36}$/);
  assert.deepEqual(put, { id: put.id, url: put.url, sha256: hash(payload), size: payload.length });
  const expectedPath = `/${bucket}/${put.id}`;
  const presigned = new URL(put.url);
  assert.equal(presigned.origin, endpoint);
  assert.equal(presigned.pathname, expectedPath);
  const query = [
    "X-Amz-Algorithm=AWS4-HMAC-SHA256",
    `X-Amz-Credential=${accessKeyId}%2F20261203%2Fauto%2Fs3%2Faws4_request`,
    "X-Amz-Date=20261203T010203Z", "X-Amz-Expires=900", "X-Amz-SignedHeaders=host",
  ].join("&");
  const prefix = endpoint + expectedPath + "?" + query + "&X-Amz-Signature=";
  assert.ok(put.url.startsWith(prefix));
  verifySignature(["GET", expectedPath, query, `host:${presigned.host}\n`, "host", "UNSIGNED-PAYLOAD"].join("\n"),
    put.url.slice(prefix.length));
  assert.equal(await f.run(["put", source], upload), 0);
  assert.notEqual(f.result().id, put.id);

  const destination = path.join(f.home, "download file.bin");
  const download = async (url, options) => {
    assert.equal(url, put.url);
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "manual");
    assert.equal(options.headers, undefined);
    const { body, digest } = objects.get(endpoint + expectedPath);
    return new Response(body, { headers: { [metadata]: digest } });
  };
  assert.equal(await f.run(["get", put.url, "--out", destination], download), 0);
  assert.deepEqual(f.result(), { id: put.id, path: destination, sha256: hash(payload), size: payload.length });
  assert.equal(fs.statSync(destination).mode & 0o777, 0o600);
  assert.deepEqual(fs.readFileSync(destination), payload);
});

test("attachments can move between separate homes and a default get lands in the recipient share directory", posix, async (t) => {
  const sender = fixture(t);
  const recipientHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "awb-share-recipient-")));
  t.after(() => fs.rmSync(recipientHome, { recursive: true, force: true }));
  const repository = path.join(sender.home, "repo");
  const repositoryFile = path.join(repository, "source.pdf");
  const attachment = path.join(sender.home, "Attachments", "review copy.pdf");
  const shareDirectory = path.join(recipientHome, ".local", "share", "agent-workbench", "share");
  const recipientConfig = path.join(recipientHome, ".config", "agent-workbench", "share.json");
  fs.mkdirSync(repository, { recursive: true });
  fs.mkdirSync(path.dirname(attachment), { recursive: true });
  fs.mkdirSync(path.dirname(recipientConfig), { recursive: true, mode: 0o700 });
  fs.writeFileSync(repositoryFile, payload);
  fs.writeFileSync(recipientConfig, JSON.stringify({ endpoint, bucket, accessKeyId, secretAccessKey }), { mode: 0o600 });
  fs.writeFileSync(attachment, payload);
  const objects = new Map();
  const uploadedIds = [];
  const fetch = async (url, options) => {
    const pathname = new URL(url).pathname;
    if (options.method === "PUT") {
      const id = pathname.split("/").at(-1);
      uploadedIds.push(id);
      objects.set(id, { body: options.body, digest: options.headers[metadata] });
      return new Response(null);
    }
    const object = objects.get(pathname.split("/").at(-1));
    return new Response(object.body, { headers: { [metadata]: object.digest } });
  };
  assert.equal(await sender.run(["put", repositoryFile], fetch), 0, sender.error());
  assert.equal(await sender.run(["put", attachment], fetch), 0, sender.error());
  const id = uploadedIds.at(-1);
  assert.equal(uploadedIds.length, 2);
  const destination = path.join(shareDirectory, id);
  const cwd = process.cwd();
  process.chdir(repository);
  try {
    assert.equal(await runShare(["get", id], recipientHome, { fetch, now }), 0, sender.error());
  } finally {
    process.chdir(cwd);
  }
  assert.equal(sender.result().path, destination);
  assert.equal(fs.statSync(shareDirectory).mode & 0o777, 0o700);
  assert.equal(fs.statSync(destination).mode & 0o777, 0o600);
  assert.deepEqual(fs.readFileSync(destination), payload);
  assert.notEqual(sender.home, recipientHome);
});

test("ID downloads use the configured origin, bucket and fixed SigV4 GET vector", posix, async (t) => {
  const f = fixture(t);
  const shareDirectory = path.join(f.home, ".local", "share", "agent-workbench", "share");
  fs.mkdirSync(shareDirectory, { recursive: true });
  const cwd = process.cwd();
  process.chdir(f.home);
  try {
    const status = await f.run(["get", id], async (url, options) => {
      assert.equal(url, `${endpoint}/${bucket}/${id}`);
      assert.equal(options.headers["x-amz-content-sha256"], hash(""));
      assert.equal(options.headers.authorization, "AWS4-HMAC-SHA256 Credential=FAKEACCESS/20261203/auto/s3/aws4_request, " +
        "SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=a18cd04d1909d9c61eb583b5c325ec6197f49d7baed519e6aabbec0fdf3227c9");
      return new Response("", { headers: { [metadata]: hash("") } });
    });
    assert.equal(status, 0, f.error());
    assert.equal(f.result().size, 0);
    assert.equal(f.result().path, path.join(shareDirectory, id));
    assert.equal(fs.statSync(path.join(shareDirectory, id)).size, 0);
  } finally {
    process.chdir(cwd);
  }
});

test("default downloads refuse a symlinked share root or an occupied destination", posix, async (t) => {
  const f = fixture(t);
  const shareDirectory = path.join(f.home, ".local", "share", "agent-workbench", "share");
  fs.mkdirSync(path.dirname(shareDirectory), { recursive: true });
  fs.symlinkSync(f.home, shareDirectory);
  assert.equal(await f.run(["get", id]), 1);
  assert.match(f.error(), /without symlinks/);
  fs.unlinkSync(shareDirectory);
  fs.mkdirSync(shareDirectory, { mode: 0o700 });
  const destination = path.join(shareDirectory, id);
  const target = path.join(f.home, "absent");
  fs.symlinkSync(target, destination);
  const fetch = () => new Response(payload, { headers: { [metadata]: hash(payload) } });
  assert.equal(await f.run(["get", id], fetch), 1);
  assert.equal(fs.readlinkSync(destination), target);
  assert.equal(fs.existsSync(target), false);
  fs.unlinkSync(destination);
  fs.writeFileSync(destination, "already here");
  assert.equal(await f.run(["get", id], fetch), 1);
  assert.equal(fs.readFileSync(destination, "utf8"), "already here");
});

test("rejects malformed, cross-origin, cross-bucket and noncanonical URLs before requesting", posix, async (t) => {
  const f = fixture(t);
  const base = `${endpoint}/${bucket}/${id}`;
  const signed = base + "?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=PEER%2F20261203%2Fauto%2Fs3%2Faws4_request&" +
    "X-Amz-Date=20261203T010203Z&X-Amz-Expires=900&X-Amz-SignedHeaders=host&X-Amz-Signature=" + "a".repeat(64);
  let requests = 0;
  const fetch = async () => { requests++; return new Response(payload); };
  for (const url of [
    "not-an-id", base, signed.replace("https:", "http:"), signed.replace("https://", "https://someone@"),
    signed.replace(".com/", ".com:443/"), signed.replace(".com/", ".com.evil.test/"),
    signed.replace(bucket, "another-bucket"), signed.replace(id, `other/../${id}`),
    signed.replace(id, `%31${id.slice(1)}`), signed + "#fragment", signed + "&X-Amz-Expires=900",
    signed.replace("X-Amz-SignedHeaders=host", "X-Amz-SignedHeaders=other"),
  ]) {
    assert.equal(await f.run(["get", url], fetch), 1);
    assert.match(f.error(), /expected a share ID or a presigned GET URL/);
  }
  assert.equal(requests, 0);
});

test("failed downloads keep the destination absent without exposing URL or credential details", posix, async (t) => {
  const f = fixture(t);
  const output = path.join(f.home, "absent");
  const errors = [
    [() => { throw new Error(`${secretAccessKey} ?X-Amz-Signature=private`); }, /R2 request failed/],
    [() => new Response(null, { status: 302, headers: { location: "https://example.org?token=private" } }), /HTTP 302/],
    [() => new Response(payload), /SHA-256 metadata/],
    [() => new Response(payload, { headers: { [metadata]: "bogus" } }), /SHA-256 metadata/],
    [() => new Response(payload, { headers: { [metadata]: hash("tampered") } }), /does not match/],
    [() => new Response(payload, { headers: { [metadata]: hash(payload), "content-length": "50000001" } }), /50,000,000/],
    [() => {
      const chunk = Buffer.alloc(10_000_000);
      let count = 0;
      const stream = new ReadableStream({ pull(controller) {
        if (count++ < 6) controller.enqueue(chunk);
        else controller.close();
      } });
      return new Response(stream, { headers: { [metadata]: hash(payload) } });
    }, /exceeds the 50,000,000-byte limit/],
  ];
  for (const [response, message] of errors) {
    assert.equal(await f.run(["get", id, "--out", output], (_, options) => {
      assert.equal(options.redirect, "manual");
      return response();
    }), 1);
    assert.match(f.error(), message);
    assert.doesNotMatch(f.error(), /X-Amz|private|fakeSecretForTests|FAKEACCESS/);
    assert.equal(fs.existsSync(output), false);
  }
  assert.deepEqual(fs.readdirSync(f.home), [".config"]);
});

test("configuration, source and destination enforce file type, permissions and the upload ceiling", posix, async (t) => {
  const f = fixture(t);
  const source = path.join(f.home, "source");
  const link = path.join(f.home, "link");
  fs.writeFileSync(source, payload);
  fs.symlinkSync(source, link);
  let requests = 0;
  const fetch = async () => {
    requests++;
    return new Response(payload, { headers: { [metadata]: hash(payload) } });
  };
  for (const config of [
    { endpoint: endpoint + "/path" }, { endpoint: endpoint + "/#" }, { endpoint: "https://example.org" },
    { endpoint: endpoint.replace("https:", "http:") }, { bucket: "something/else" }, { secretAccessKey: " " },
  ]) {
    f.writeConfig(config);
    assert.equal(await f.run(["put", source], fetch), 1);
    assert.match(f.error(), /valid ~\/\.config/);
  }
  f.writeConfig();
  const configDirectory = path.dirname(f.config);
  fs.chmodSync(configDirectory, 0o755);
  assert.equal(await f.run(["put", source], fetch), 1);
  assert.match(f.error(), /directory with mode 0700/);
  fs.chmodSync(configDirectory, 0o700);
  fs.renameSync(configDirectory, configDirectory + ".real");
  fs.symlinkSync(configDirectory + ".real", configDirectory);
  assert.equal(await f.run(["put", source], fetch), 1);
  fs.unlinkSync(configDirectory);
  fs.renameSync(configDirectory + ".real", configDirectory);
  fs.chmodSync(f.config, 0o644);
  assert.equal(await f.run(["put", source], fetch), 1);
  fs.chmodSync(f.config, 0o600);
  fs.renameSync(f.config, f.config + ".real");
  fs.symlinkSync(f.config + ".real", f.config);
  assert.equal(await f.run(["put", source], fetch), 1);
  fs.unlinkSync(f.config);
  fs.renameSync(f.config + ".real", f.config);
  assert.equal(await f.run(["put", link], fetch), 1);
  assert.match(f.error(), /upload source/);
  fs.truncateSync(source, 50_000_001);
  assert.equal(await f.run(["put", source], fetch), 1);
  assert.match(f.error(), /exceeds the 50,000,000-byte limit/);
  fs.truncateSync(source, payload.length);
  assert.equal(requests, 0);

  const dangling = path.join(f.home, "dangling");
  const alias = path.join(f.home, "alias");
  fs.symlinkSync(path.join(f.home, "missing"), dangling);
  fs.symlinkSync(f.home, alias);
  for (const output of [source, link, dangling, path.join(alias, "missing-parent", "new")]) {
    assert.equal(await f.run(["get", id, "--out", output], fetch), 1);
    assert.match(f.error(), /could not create download/);
  }
  assert.deepEqual(fs.readFileSync(source), payload);
  assert.equal(fs.lstatSync(dangling).isSymbolicLink(), true);
  assert.equal(fs.existsSync(path.join(f.home, "new")), false);
  assert.equal(fs.existsSync(path.join(f.home, "missing")), false);
  assert.equal(fs.readdirSync(f.home).some((file) => file.startsWith(".awb-share-")), false);

  assert.equal(await runShare(["put", path.join(alias, "source")], alias, { fetch, now }), 0, f.error());
  const output = path.join(alias, "new");
  assert.equal(await runShare(["get", id, "--out", output], alias, { fetch, now }), 0, f.error());
  assert.equal(f.result().path, output);
  assert.deepEqual(fs.readFileSync(path.join(f.home, "new")), payload);
});

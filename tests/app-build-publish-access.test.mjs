import assert from "node:assert/strict";
import { test } from "node:test";
import {
  authorizationCode,
  discover,
  hasAlphanumericChallengePrefix,
  matchesAuthorizationIssuer,
  trustedEndpoint,
} from "../skills/app-build-publish/assets/expo-starter/src/access-protocol.ts";

const teamHost = "sample-team.cloudflareaccess.com";
const teamOrigin = `https://${teamHost}`;
const customOrigin = "https://access.example.com";

test("authorization metadata accepts the exact HTTPS issuer and Cloudflare's documented bare issuer", () => {
  assert.equal(matchesAuthorizationIssuer(teamOrigin, teamOrigin), true);
  assert.equal(matchesAuthorizationIssuer(teamHost, teamOrigin), true);
  assert.equal(matchesAuthorizationIssuer(customOrigin, customOrigin), true);
  assert.equal(matchesAuthorizationIssuer(`${teamOrigin}:8443`, `${teamOrigin}:8443`), true);
});

test("authorization metadata rejects other hosts and issuer URL variations", () => {
  for (const issuer of [
    "other-team.cloudflareaccess.com",
    "https://other-team.cloudflareaccess.com",
    `${teamHost}.example.com`,
    `http://${teamHost}`,
    `${teamHost}/oauth`,
    `${teamOrigin}/oauth`,
    `${teamHost}:8443`,
    `${teamOrigin}:8443`,
    `${teamOrigin}:443`,
  ]) {
    assert.equal(matchesAuthorizationIssuer(issuer, teamOrigin), false, issuer);
  }
});

test("bare issuers require a configured Cloudflare team origin without a custom port", () => {
  assert.equal(matchesAuthorizationIssuer("access.example.com", customOrigin), false);
  assert.equal(matchesAuthorizationIssuer("cloudflareaccess.com", "https://cloudflareaccess.com"), false);
  assert.equal(matchesAuthorizationIssuer("nested.sample-team.cloudflareaccess.com", `https://nested.${teamHost}`), false);
  assert.equal(matchesAuthorizationIssuer(teamHost, `${teamOrigin}:8443`), false);
});

test("OAuth endpoints require HTTPS at the pinned origin and return the parsed URL", () => {
  assert.equal(trustedEndpoint(`${teamOrigin}/oauth/../authorize`, teamOrigin), `${teamOrigin}/authorize`);
  assert.equal(trustedEndpoint(`${teamOrigin}/token?tenant=sample`, teamOrigin), `${teamOrigin}/token?tenant=sample`);
  const blobEndpoint = `blob:${teamOrigin}/authorize`;
  assert.equal(new URL(blobEndpoint).origin, teamOrigin);
  for (const endpoint of [
    blobEndpoint,
    `http://${teamHost}/authorize`,
    `${teamOrigin}.evil.example/authorize`,
    `https://evil.${teamHost}/authorize`,
    `${customOrigin}/authorize`,
    `https://${teamHost}:8443/authorize`,
    `https://username:password@${teamHost}/authorize`,
    `${teamOrigin}/authorize#`,
    `${teamOrigin}/authorize#fragment`,
    "https://[",
    "/authorize",
    undefined,
  ]) {
    assert.throws(() => trustedEndpoint(endpoint, teamOrigin), /OAuth endpoint/, String(endpoint));
  }
});

const config = {
  resource: "https://api.example.com/protected/",
  issuer: teamOrigin,
  clientId: "sample-client",
  redirectUri: "example.nativeapp://oauth/callback",
};
const resourceMetadata = "https://api.example.com/.well-known/oauth-protected-resource";
const issuerMetadata = `${teamOrigin}/.well-known/oauth-authorization-server`;
const protectedResource = { resource: config.resource, authorization_servers: [teamOrigin] };
const authorizationServer = {
  issuer: teamHost,
  authorization_endpoint: `${teamOrigin}/oauth/../authorize`,
  token_endpoint: `${teamOrigin}/token?tenant=sample`,
  code_challenge_methods_supported: ["S256"],
  token_endpoint_auth_methods_supported: ["none"],
  grant_types_supported: ["authorization_code", "refresh_token"],
};

function mockDiscovery({ challenge = resourceMetadata, resource = protectedResource, issuer = authorizationServer } = {}) {
  const calls = [];
  const fetch = async (url, options) => {
    calls.push(url);
    assert.deepEqual(options, url === config.resource
      ? { credentials: "omit", redirect: "error", headers: { Accept: "application/json" } }
      : { credentials: "omit", redirect: "error" });
    if (url === config.resource) {
      return new Response(null, { status: 401, headers: { "www-authenticate": `Bearer resource_metadata="${challenge}"` } });
    }
    if (url === resourceMetadata) return Response.json(resource);
    if (url === issuerMetadata) return Response.json(issuer);
    assert.fail(`Unexpected discovery request to ${url}`);
  };
  return { calls, fetch };
}

test("discovery reads the pinned resource and issuer without credentials or redirects", async () => {
  const { calls, fetch } = mockDiscovery();
  assert.deepEqual(await discover(config, fetch), {
    authorizationEndpoint: `${teamOrigin}/authorize`,
    tokenEndpoint: `${teamOrigin}/token?tenant=sample`,
  });
  assert.deepEqual(calls, [config.resource, resourceMetadata, issuerMetadata]);
});

test("discovery stops before requesting untrusted metadata", async () => {
  for (const challenge of [`${customOrigin}/metadata`, `blob:${resourceMetadata}`]) {
    const { calls, fetch } = mockDiscovery({ challenge });
    await assert.rejects(discover(config, fetch), /Unexpected OAuth endpoint/);
    assert.deepEqual(calls, [config.resource]);
  }

  for (const resource of [
    { ...protectedResource, resource: config.resource.slice(0, -1) },
    { ...protectedResource, authorization_servers: [teamHost, customOrigin] },
  ]) {
    const { calls, fetch } = mockDiscovery({ resource });
    await assert.rejects(discover(config, fetch), /Unexpected protected resource metadata/);
    assert.deepEqual(calls, [config.resource, resourceMetadata]);
  }
});

test("discovery rejects mismatched issuer capabilities and unsafe OAuth endpoints", async () => {
  for (const [issuer, error] of [
    [{ issuer: customOrigin }, /issuer or capabilities mismatch/],
    [{ code_challenge_methods_supported: ["plain"] }, /issuer or capabilities mismatch/],
    [{ authorization_endpoint: `${teamOrigin}/authorize?prompt=login` }, /Unexpected OAuth endpoint/],
    [{ authorization_endpoint: `${teamOrigin}/authorize?` }, /Unexpected OAuth endpoint/],
    [{ token_endpoint: `blob:${teamOrigin}/token` }, /Unexpected OAuth endpoint/],
    [{ token_endpoint: `${customOrigin}/token` }, /Unexpected OAuth endpoint/],
  ]) {
    const { fetch } = mockDiscovery({ issuer: { ...authorizationServer, ...issuer } });
    await assert.rejects(discover(config, fetch), error);
  }
});

test("authorization callbacks require the exact URI and state", () => {
  const { redirectUri } = config;
  const params = { code: "sample-code", state: "sample-state" };
  const query = `?${new URLSearchParams(params)}`;
  assert.equal(authorizationCode(`${redirectUri}${query}`, params, redirectUri, params.state), params.code);
  assert.throws(() => authorizationCode(`${redirectUri}${query}`, params, redirectUri, "other-state"), /Unexpected authorization callback/);
  assert.throws(() => authorizationCode(`${redirectUri}-other${query}`, params, redirectUri, params.state), /Unexpected authorization callback/);
  assert.throws(() => authorizationCode(`${redirectUri}${query}#`, params, redirectUri, params.state), /Unexpected authorization callback/);
});

test("Cloudflare's PKCE prefix permits ASCII letters and digits", () => {
  for (const challenge of ["A_suffix", "z-suffix", "0-suffix"]) {
    assert.equal(hasAlphanumericChallengePrefix(challenge), true);
  }
  for (const challenge of ["-suffix", "_suffix", "", "é-suffix"]) {
    assert.equal(hasAlphanumericChallengePrefix(challenge), false);
  }
});

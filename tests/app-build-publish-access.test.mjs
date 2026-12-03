import assert from "node:assert/strict";
import { test } from "node:test";
import { matchesAuthorizationIssuer } from "../skills/app-build-publish/assets/expo-starter/src/access-issuer.ts";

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

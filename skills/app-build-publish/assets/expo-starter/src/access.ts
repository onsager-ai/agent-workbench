import { AuthRequest, CodeChallengeMethod, ResponseType } from 'expo-auth-session';
import { randomUUID } from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import { fetch } from 'expo/fetch';

import { authorizationCode, discover, hasAlphanumericChallengePrefix, requestPolicy } from './access-protocol';
import type { AccessConfig } from './access-protocol';

export type { AccessConfig } from './access-protocol';

const refreshKey = 'access.refresh';
const storage = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const privateCallback = /^[a-z][a-z0-9+.-]*\.[a-z0-9+.-]+:\/\/[a-z0-9.-]+\/[a-z0-9/_-]+$/;

export type Session = {
  accessToken: string;
  expiresAt: number;
};

export function readAccessConfig(): AccessConfig | null {
  const resource = process.env.EXPO_PUBLIC_ACCESS_RESOURCE;
  const issuer = process.env.EXPO_PUBLIC_ACCESS_ISSUER;
  const clientId = process.env.EXPO_PUBLIC_ACCESS_CLIENT_ID;
  const redirectUri = process.env.EXPO_PUBLIC_ACCESS_REDIRECT_URI;
  if (!resource || !issuer || !clientId || !redirectUri || !privateCallback.test(redirectUri)) {
    return null;
  }

  try {
    const url = new URL(resource);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash &&
        issuer.startsWith('https://') && new URL(issuer).origin === issuer) {
      return { resource, issuer, clientId, redirectUri };
    }
  } catch {
    return null;
  }
  return null;
}

function binding(config: AccessConfig) {
  return JSON.stringify([config.issuer, config.resource, config.clientId, config.redirectUri]);
}

async function finishGrant(
  config: AccessConfig,
  tokenEndpoint: string,
  grant: Record<string, string>,
  previousRefreshToken?: string,
): Promise<Session | null> {
  const body = new URLSearchParams({ ...grant, client_id: config.clientId });
  const response = await fetch(tokenEndpoint, {
    ...requestPolicy,
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  const token = await response.json();
  if (previousRefreshToken && response.status === 400 && token.error === 'invalid_grant') {
    await clearSession();
    return null;
  }
  if (!response.ok || token.token_type?.toLowerCase() !== 'bearer' ||
      typeof token.access_token !== 'string' || !token.access_token ||
      !Number.isFinite(token.expires_in) || token.expires_in <= 0) {
    throw new Error('Managed OAuth grant failed');
  }

  const refreshToken = token.refresh_token ?? previousRefreshToken;
  if (typeof refreshToken !== 'string' || !refreshToken) {
    throw new Error('Missing refresh credential');
  }

  const session = {
    accessToken: token.access_token,
    expiresAt: Date.now() + token.expires_in * 1000,
  };
  // Save a rotated credential before the API check so a transient outage cannot lose it.
  await SecureStore.setItemAsync(refreshKey, JSON.stringify({
    binding: binding(config),
    refreshToken,
  }), storage);

  const probe = await fetch(config.resource, {
    ...requestPolicy,
    headers: { Accept: 'application/json', Authorization: `Bearer ${session.accessToken}` },
  });
  if (probe.status === 401 || probe.status === 403) {
    await clearSession();
    throw new Error('Protected resource rejected the session');
  }
  if (!probe.ok) throw new Error('Protected resource is unavailable');
  return session;
}

async function buildAuthorizationRequest(config: AccessConfig) {
  // Cloudflare requires an alphanumeric first character in the S256 challenge.
  for (let attempt = 0; attempt < 5; attempt++) {
    const request = new AuthRequest({
      clientId: config.clientId,
      redirectUri: config.redirectUri,
      responseType: ResponseType.Code,
      state: randomUUID(),
      codeChallengeMethod: CodeChallengeMethod.S256,
      usePKCE: true,
      extraParams: { resource: config.resource },
    });
    const { codeChallenge } = await request.getAuthRequestConfigAsync();
    const codeVerifier = request.codeVerifier;
    if (!codeChallenge || !codeVerifier) throw new Error('Missing PKCE challenge or verifier');
    if (hasAlphanumericChallengePrefix(codeChallenge)) return { request, codeVerifier };
  }
  throw new Error('Could not generate a compatible PKCE challenge');
}

export async function signIn(config: AccessConfig): Promise<Session | null> {
  const discovery = await discover(config, fetch);
  const { request, codeVerifier } = await buildAuthorizationRequest(config);

  const result = await request.promptAsync(discovery, { preferEphemeralSession: true });
  if (result.type === 'cancel' || result.type === 'dismiss') return null;
  if (result.type !== 'success') throw new Error('Unexpected authorization callback');
  const code = authorizationCode(result.url, result.params, config.redirectUri, request.state);

  return finishGrant(config, discovery.tokenEndpoint, {
    grant_type: 'authorization_code',
    code,
    code_verifier: codeVerifier,
    redirect_uri: config.redirectUri,
  });
}

export async function restoreSession(config: AccessConfig): Promise<Session | null> {
  const stored = await SecureStore.getItemAsync(refreshKey, storage);
  if (!stored) return null;

  const saved = JSON.parse(stored);
  if (saved.binding !== binding(config) || typeof saved.refreshToken !== 'string' || !saved.refreshToken) {
    await clearSession();
    return null;
  }

  const discovery = await discover(config, fetch);
  return finishGrant(config, discovery.tokenEndpoint, {
    grant_type: 'refresh_token',
    refresh_token: saved.refreshToken,
  }, saved.refreshToken);
}

export async function clearSession() {
  await SecureStore.deleteItemAsync(refreshKey, storage);
}

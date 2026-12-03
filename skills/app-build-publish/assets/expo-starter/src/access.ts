import { AuthRequest, CodeChallengeMethod, ResponseType } from 'expo-auth-session';
import { randomUUID } from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import { fetch } from 'expo/fetch';

import { matchesAuthorizationIssuer } from './access-issuer';

const refreshKey = 'access.refresh';
const storage = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const requestPolicy = { credentials: 'omit', redirect: 'error' } as const;
const privateCallback = /^[a-z][a-z0-9+.-]*\.[a-z0-9+.-]+:\/\/[a-z0-9.-]+\/[a-z0-9/_-]+$/;

export type AccessConfig = {
  resource: string;
  issuer: string;
  clientId: string;
  redirectUri: string;
};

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

async function fetchResource(config: AccessConfig, accessToken?: string) {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;

  return fetch(config.resource, { ...requestPolicy, headers });
}

function trustedEndpoint(value: unknown, origin: string): string {
  if (typeof value !== 'string') throw new Error('Missing OAuth endpoint');
  const url = new URL(value);
  if (url.origin !== origin || url.username || url.password || url.hash) {
    throw new Error('Unexpected OAuth endpoint');
  }
  return value;
}

async function readMetadata(url: string) {
  const response = await fetch(url, requestPolicy);
  if (!response.ok) throw new Error('OAuth metadata is unavailable');
  return response.json();
}

async function discover(config: AccessConfig) {
  const probe = await fetchResource(config);
  const challenge = probe.headers.get('www-authenticate') ?? '';
  const metadataUrl = /^Bearer\b/i.test(challenge) && /\bresource_metadata="([^"]+)"/i.exec(challenge)?.[1];
  if (probe.status !== 401 || !metadataUrl) throw new Error('Managed OAuth challenge is missing');

  const resource = await readMetadata(trustedEndpoint(metadataUrl, new URL(config.resource).origin));
  if (resource.resource !== config.resource || !Array.isArray(resource.authorization_servers) ||
      !resource.authorization_servers.includes(config.issuer)) {
    throw new Error('Unexpected protected resource metadata');
  }

  const metadata = await readMetadata(`${config.issuer}/.well-known/oauth-authorization-server`);
  if (!matchesAuthorizationIssuer(metadata.issuer, config.issuer) ||
      !metadata.code_challenge_methods_supported?.includes('S256') ||
      !metadata.token_endpoint_auth_methods_supported?.includes('none') ||
      !metadata.grant_types_supported?.includes('authorization_code') ||
      !metadata.grant_types_supported?.includes('refresh_token')) {
    throw new Error('Managed OAuth issuer or capabilities mismatch');
  }

  return {
    authorizationEndpoint: trustedEndpoint(metadata.authorization_endpoint, config.issuer),
    tokenEndpoint: trustedEndpoint(metadata.token_endpoint, config.issuer),
  };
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

  const probe = await fetchResource(config, session.accessToken);
  if (probe.status === 401 || probe.status === 403) {
    await clearSession();
    throw new Error('Protected resource rejected the session');
  }
  if (!probe.ok) throw new Error('Protected resource is unavailable');
  return session;
}

export async function signIn(config: AccessConfig): Promise<Session | null> {
  const discovery = await discover(config);
  const request = new AuthRequest({
    clientId: config.clientId,
    redirectUri: config.redirectUri,
    responseType: ResponseType.Code,
    state: randomUUID(),
    codeChallengeMethod: CodeChallengeMethod.S256,
    usePKCE: true,
    extraParams: { resource: config.resource },
  });

  const result = await request.promptAsync(discovery, { preferEphemeralSession: true });
  if (result.type === 'cancel' || result.type === 'dismiss') return null;
  if (result.type !== 'success' || result.params.state !== request.state ||
      result.url.split('?')[0] !== config.redirectUri || result.url.includes('#') ||
      !result.params.code || !request.codeVerifier) {
    throw new Error('Unexpected authorization callback');
  }

  return finishGrant(config, discovery.tokenEndpoint, {
    grant_type: 'authorization_code',
    code: result.params.code,
    code_verifier: request.codeVerifier,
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

  const discovery = await discover(config);
  return finishGrant(config, discovery.tokenEndpoint, {
    grant_type: 'refresh_token',
    refresh_token: saved.refreshToken,
  }, saved.refreshToken);
}

export async function clearSession() {
  await SecureStore.deleteItemAsync(refreshKey, storage);
}

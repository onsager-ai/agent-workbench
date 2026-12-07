export type AccessConfig = {
  resource: string;
  issuer: string;
  clientId: string;
  redirectUri: string;
};

export const requestPolicy = { credentials: 'omit', redirect: 'error' } as const;

type DiscoveryFetch = (
  url: string,
  options: typeof requestPolicy & { headers?: Record<string, string> },
) => Promise<Pick<Response, 'ok' | 'status' | 'headers' | 'json'>>;

export function matchesAuthorizationIssuer(metadataIssuer: unknown, configuredIssuer: string): boolean {
  if (metadataIssuer === configuredIssuer) return true;

  // Cloudflare's authorization-server metadata can report just the team hostname.
  const team = /^https:\/\/([a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.cloudflareaccess\.com)$/.exec(configuredIssuer);
  return team !== null && metadataIssuer === team[1];
}

export function trustedEndpoint(value: unknown, origin: string, allowQuery = true): string {
  if (typeof value !== 'string') throw new Error('Missing OAuth endpoint');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Malformed OAuth endpoint');
  }
  if (url.protocol !== 'https:' || url.origin !== origin || url.username || url.password ||
      url.href.includes('#') || (!allowQuery && url.href.includes('?'))) {
    throw new Error('Unexpected OAuth endpoint');
  }
  return url.href;
}

function supports(values: unknown, value: string): boolean {
  return Array.isArray(values) && values.includes(value);
}

export async function discover(config: AccessConfig, fetch: DiscoveryFetch) {
  async function readMetadata(url: string) {
    const response = await fetch(url, requestPolicy);
    if (!response.ok) throw new Error('OAuth metadata is unavailable');
    return response.json();
  }

  const probe = await fetch(config.resource, { ...requestPolicy, headers: { Accept: 'application/json' } });
  const challenge = probe.headers.get('www-authenticate') ?? '';
  const metadataUrl = /^Bearer\b/i.test(challenge) && /\bresource_metadata="([^"]+)"/i.exec(challenge)?.[1];
  if (probe.status !== 401 || !metadataUrl) throw new Error('Managed OAuth challenge is missing');

  const resource = await readMetadata(trustedEndpoint(metadataUrl, new URL(config.resource).origin));
  if (resource?.resource !== config.resource || !supports(resource.authorization_servers, config.issuer)) {
    throw new Error('Unexpected protected resource metadata');
  }

  const metadata = await readMetadata(`${config.issuer}/.well-known/oauth-authorization-server`);
  if (!matchesAuthorizationIssuer(metadata?.issuer, config.issuer) ||
      !supports(metadata.code_challenge_methods_supported, 'S256') ||
      !supports(metadata.token_endpoint_auth_methods_supported, 'none') ||
      !supports(metadata.grant_types_supported, 'authorization_code') ||
      !supports(metadata.grant_types_supported, 'refresh_token')) {
    throw new Error('Managed OAuth issuer or capabilities mismatch');
  }

  return {
    // Expo AuthSession adds its own query string to this endpoint.
    authorizationEndpoint: trustedEndpoint(metadata.authorization_endpoint, config.issuer, false),
    tokenEndpoint: trustedEndpoint(metadata.token_endpoint, config.issuer),
  };
}

export function hasAlphanumericChallengePrefix(challenge: string): boolean {
  return /^[A-Za-z0-9]/.test(challenge);
}

export function authorizationCode(
  url: string, params: Record<string, string>, redirectUri: string, state: string,
): string {
  if (params.state !== state || url.split('?')[0] !== redirectUri || url.includes('#') || !params.code) {
    throw new Error('Unexpected authorization callback');
  }
  return params.code;
}

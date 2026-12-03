export function matchesAuthorizationIssuer(metadataIssuer: unknown, configuredIssuer: string): boolean {
  if (metadataIssuer === configuredIssuer) return true;

  // Cloudflare's authorization-server metadata can report just the team hostname.
  const team = /^https:\/\/([a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.cloudflareaccess\.com)$/.exec(configuredIssuer);
  return team !== null && metadataIssuer === team[1];
}

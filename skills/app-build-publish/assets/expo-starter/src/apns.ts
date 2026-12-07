import type { Session } from './access';

type AppRoute = { screen: 'proposal'; reference: string };

// Call after sign-in on notification tap. The app server must authorize the
// subsequent read and every action, since a notification is untrusted input.
export function routeNotification(payload: unknown, session: Session | null): AppRoute | null {
  if (!session || session.expiresAt <= Date.now()) return null;
  if (!payload || typeof payload !== 'object' || !('proposalRef' in payload)) return null;

  const reference = payload.proposalRef;
  if (typeof reference !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(reference)) return null;
  return { screen: 'proposal', reference };
}

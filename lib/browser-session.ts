import { SUPABASE_PUBLISHABLE_KEY, SUPABASE_URL } from '@/lib/supabase-public';

export type AuthSession = {
  access_token: string;
  refresh_token?: string;
  expires_at?: number;
  expires_in?: number;
  user?: { id?: string; email?: string; user_metadata?: { full_name?: string; name?: string }; app_metadata?: { provider?: string } };
};

export const AUTH_STORAGE_KEY = 'gic-loosemouth-session';

// Share a rotation within this page only while the same stored session is current.
let pending: { snapshot: string; request: Promise<AuthSession | null> } | undefined;

// Coordinate tabs on the same origin. In older browsers the snapshot checks
// and shared in-page request still apply. Sign-out never waits on a network lock.
async function exclusive<T>(scope: 'refresh' | 'storage', run: () => Promise<T>): Promise<T> {
  const locks = window.navigator?.locks;
  return locks ? await locks.request(AUTH_STORAGE_KEY + ':' + scope, run) : run();
}

function readStored() {
  try {
    const snapshot = localStorage.getItem(AUTH_STORAGE_KEY);
    if (snapshot === null) return null;
    const session = JSON.parse(snapshot) as AuthSession;
    if (typeof session?.access_token !== 'string' || !session.access_token) throw new Error();
    return { snapshot, session };
  } catch {
    throw new Error('Unable to read your saved session. Please sign in again.');
  }
}

export function saveBrowserSession(next: AuthSession | null, expected?: string): Promise<boolean> {
  return exclusive('storage', async () => {
    if (expected !== undefined && localStorage.getItem(AUTH_STORAGE_KEY) !== expected) return false;
    if (next) localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(next));
    else localStorage.removeItem(AUTH_STORAGE_KEY);
    return true;
  });
}

function fresh(session: AuthSession) {
  return Boolean(session.expires_at && session.expires_at > Date.now() / 1000 + 60);
}

// A different tab may already have rotated the same account. Never pass a
// replacement account to an earlier request or rely on this for authorization.
function alreadyRotated(previous: AuthSession, current = readStored()?.session) {
  return current?.user?.id && current.user.id === previous.user?.id && fresh(current) ? current : null;
}

async function rotate(snapshot: string, session: AuthSession): Promise<AuthSession | null> {
  const current = readStored();
  if (current?.snapshot !== snapshot) return alreadyRotated(session, current?.session);
  const response = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
    method: 'POST',
    headers: { apikey: SUPABASE_PUBLISHABLE_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ refresh_token: session.refresh_token }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    if (response.status === 400 || response.status === 401) {
      return await saveBrowserSession(null, snapshot) ? null : alreadyRotated(session);
    }
    throw new Error('Your session could not be refreshed. Please try again.');
  }
  const next = await response.json() as AuthSession;
  if (!next?.access_token || !next.refresh_token) throw new Error('Your session could not be refreshed.');
  next.expires_at = next.expires_at || Math.floor(Date.now() / 1000) + (next.expires_in || 3600);
  // Check again inside the write lock after the network and response body settle.
  return await saveBrowserSession(next, snapshot) ? next : alreadyRotated(session);
}

export async function browserSession(renew?: AuthSession): Promise<AuthSession | null> {
  const record = readStored();
  if (!record) return null;
  const { snapshot, session } = record;
  if (renew) {
    if (session.access_token !== renew.access_token || session.refresh_token !== renew.refresh_token) {
      return alreadyRotated(renew, session);
    }
  } else if (fresh(session)) {
    return session;
  }
  if (!session.refresh_token) return session.expires_at ? null : session;
  if (pending?.snapshot === snapshot) return pending.request;
  const request = exclusive('refresh', () => rotate(snapshot, session));
  pending = { snapshot, request };
  try {
    return await request;
  } finally {
    if (pending?.request === request) pending = undefined;
  }
}

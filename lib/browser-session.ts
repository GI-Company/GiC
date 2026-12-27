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

function notifySessionChange() {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function')
    window.dispatchEvent(new Event('gic-session-change'));
}

export function saveBrowserSession(next: AuthSession | null, expected?: string): Promise<boolean> {
  return exclusive('storage', async () => {
    if (expected !== undefined && localStorage.getItem(AUTH_STORAGE_KEY) !== expected) return false;
    if (next) localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(next));
    else localStorage.removeItem(AUTH_STORAGE_KEY);
    notifySessionChange();
    return true;
  });
}

function sameAccount(previous: AuthSession, current: AuthSession) {
  const id = previous.user?.id;
  return typeof id === 'string' && id.length > 0 && id === current.user?.id;
}

// Only clear the session that the sign-out action belongs to, including a
// newer rotation of that account. A different tab may have switched accounts.
export function clearBrowserSession(previous: AuthSession): Promise<void> {
  return exclusive('storage', async () => {
    const current = readStored()?.session;
    if (current && (current.access_token === previous.access_token || sameAccount(previous, current))) {
      localStorage.removeItem(AUTH_STORAGE_KEY);
      notifySessionChange();
    }
  });
}

function fresh(session: AuthSession) {
  return Boolean(session.expires_at && session.expires_at > Date.now() / 1000 + 60);
}

// A different tab may already have rotated the same account. Never pass a
// replacement account to an earlier request or rely on this for authorization.
function alreadyRotated(previous: AuthSession, current = readStored()?.session) {
  return current && sameAccount(previous, current) && fresh(current) ? current : null;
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
  // Prefer the absolute expiry. Only default when both fields are absent.
  // Never concatenate a string lifetime onto the Unix timestamp.
  const now = Math.floor(Date.now() / 1000);
  const lifetime = next?.expires_in === undefined ? 3600 : next.expires_in;
  const expiresAt = next?.expires_at !== undefined ? next.expires_at
    : typeof lifetime === 'number' ? now + lifetime : NaN;
  // A refresh may rotate credentials, but it must preserve a known account.
  // Older stored sessions may lack user metadata until their first refresh.
  if (typeof next?.access_token !== 'string' || !next.access_token.trim()
    || typeof next.refresh_token !== 'string' || !next.refresh_token.trim()
    || !Number.isSafeInteger(expiresAt) || expiresAt <= now
    || !Number.isFinite(new Date(expiresAt * 1000).getTime())
    || (session.user?.id !== undefined && !sameAccount(session, next))) {
    // Without Web Locks, another tab may have completed a valid rotation
    // during this request. Never substitute the unchanged session on failure.
    const latest = readStored();
    if (latest && latest.snapshot !== snapshot) {
      const winner = alreadyRotated(session, latest.session);
      if (winner) return winner;
    }
    throw new Error('Your session could not be refreshed.');
  }
  next.expires_at = expiresAt;
  // Check again inside the write lock after the network and response body settle.
  return await saveBrowserSession(next, snapshot) ? next : alreadyRotated(session);
}

export async function browserSession(renew?: AuthSession): Promise<AuthSession | null> {
  const record = readStored();
  if (!record) return null;
  const { snapshot, session } = record;
  const changed = renew && (session.access_token !== renew.access_token || session.refresh_token !== renew.refresh_token);
  if (renew && changed && !sameAccount(renew, session)) return null;
  // A suspended tab can wake after a newer rotation is itself due for renewal.
  // Only force renewal for an unchanged timer. Otherwise use the current record.
  if ((!renew || changed) && fresh(session)) return session;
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

// Reconcile a mounted workspace without transferring it to a different user.
// An expired rotation needs a refresh now, before the UI receives its token.
export async function workspaceSession(previous: AuthSession, scheduled = false): Promise<AuthSession | null> {
  const current = readStored()?.session;
  if (!current || previous.user?.id !== current.user?.id) return null;
  const unchanged = current.access_token === previous.access_token && current.refresh_token === previous.refresh_token;
  if (!current.refresh_token || (!unchanged && !sameAccount(previous, current))) return null;
  if (scheduled || !current.expires_at || current.expires_at <= Date.now() / 1000) return browserSession(previous);
  return unchanged ? previous : current;
}

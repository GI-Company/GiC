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

async function rotate(snapshot: string, refreshToken: string): Promise<AuthSession | null> {
  const response = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
    method: 'POST',
    headers: { apikey: SUPABASE_PUBLISHABLE_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ refresh_token: refreshToken }),
  });
  if (!response.ok) {
    if (localStorage.getItem(AUTH_STORAGE_KEY) !== snapshot) return null;
    if (response.status === 400 || response.status === 401) {
      localStorage.removeItem(AUTH_STORAGE_KEY);
      return null;
    }
    throw new Error('Your session could not be refreshed. Please try again.');
  }
  const next = await response.json() as AuthSession;
  // A logout or another sign-in can happen while reading the response body.
  if (localStorage.getItem(AUTH_STORAGE_KEY) !== snapshot) return null;
  if (!next?.access_token || !next.refresh_token) throw new Error('Your session could not be refreshed.');
  next.expires_at = next.expires_at || Math.floor(Date.now() / 1000) + (next.expires_in || 3600);
  localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(next));
  return next;
}

export async function browserSession(renew?: AuthSession): Promise<AuthSession | null> {
  let snapshot: string | null;
  let stored: AuthSession;
  try {
    snapshot = localStorage.getItem(AUTH_STORAGE_KEY);
    if (!snapshot) return null;
    stored = JSON.parse(snapshot);
  } catch { return null; }
  if (!stored?.access_token) return null;
  if (renew) {
    // An old timer must never refresh a replacement account.
    if (stored.access_token !== renew.access_token || stored.refresh_token !== renew.refresh_token) return null;
  } else if (stored.expires_at && stored.expires_at > Date.now() / 1000 + 60) {
    return stored;
  }
  if (!stored.refresh_token) return stored.expires_at ? null : stored;
  if (pending?.snapshot === snapshot) return pending.request;
  const request = rotate(snapshot, stored.refresh_token);
  pending = { snapshot, request };
  try {
    return await request;
  } finally {
    if (pending?.request === request) pending = undefined;
  }
}

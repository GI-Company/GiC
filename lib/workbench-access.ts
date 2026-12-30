import { createHash } from 'node:crypto';
import { consumeQuota } from '@/lib/inference-quota';
import { parseLoosemouthEntitlementRows } from '@/lib/loosemouth-entitlements';
import type { NextRequest } from 'next/server';
import { SUPABASE_PUBLISHABLE_KEY, SUPABASE_URL } from '@/lib/supabase-public';

export const WORKBENCH_LIMIT = 8;
const WORKBENCH_WINDOW_SECONDS = 3600;

export function consumeWorkbenchQuota(userId: string) {
  const actorKey = `artifact:${createHash('sha256').update(userId).digest('hex')}`;
  return consumeQuota(actorKey, WORKBENCH_LIMIT, WORKBENCH_WINDOW_SECONDS);
}

export async function user(req: NextRequest) {
  const authorization = req.headers.get('authorization');
  if (!authorization?.startsWith('Bearer ')) return null;

  try {
    const response = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: {
        apikey: SUPABASE_PUBLISHABLE_KEY,
        Authorization: authorization,
      },
      cache: 'no-store',
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) return null;
    // Do not coerce malformed identities into shared entitlement or quota keys.
    const identity: unknown = await response.json();
    if (!identity || typeof identity !== 'object' || !('id' in identity)) return null;
    const { id } = identity;
    if (typeof id !== 'string' || !id || id.trim() !== id) return null;
    return { id };
  } catch {
    return null;
  }
}

function entitlementUnavailable(reason: string): null {
  console.warn('loosemouth_workbench_entitlement_unavailable', reason);
  return null;
}

export async function entitlement(userId: string): Promise<'free' | 'paid' | 'enhanced' | null> {
  const secret = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!secret) return entitlementUnavailable('configuration');

  try {
    const url = new URL('/rest/v1/loosemouth_billing_entitlements', SUPABASE_URL);
    url.searchParams.set('select', 'tier,subscription_status');
    url.searchParams.set('user_id', `eq.${userId}`);
    url.searchParams.set('limit', '1');
    const response = await fetch(url, {
      headers: { apikey: secret, Authorization: `Bearer ${secret}` },
      cache: 'no-store',
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) return entitlementUnavailable('upstream_http');
    const row = parseLoosemouthEntitlementRows(await response.json());
    if (row === undefined) return entitlementUnavailable('invalid_payload');
    return row?.subscription_status === 'active' || row?.subscription_status === 'trialing' ? row.tier : 'free';
  } catch (error) {
    if (error instanceof SyntaxError) return entitlementUnavailable('invalid_json');
    if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
      return entitlementUnavailable('timeout');
    }
    return entitlementUnavailable('lookup_failed');
  }
}

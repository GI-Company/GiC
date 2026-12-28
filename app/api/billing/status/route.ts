import { NextRequest, NextResponse } from 'next/server';
import { SUPABASE_PUBLISHABLE_KEY, SUPABASE_URL } from '@/lib/supabase-public';

export const runtime = 'nodejs';

const headers = { 'Cache-Control': 'no-store' };
const entitlementFields = 'tier,subscription_status,current_period_end,cancel_at_period_end,trial_started_at,trial_end';

// Stripe subscription statuses persisted by the billing webhook.
const subscriptionStatuses = new Set([
  'active', 'trialing', 'past_due', 'canceled', 'unpaid', 'incomplete', 'incomplete_expired', 'paused',
]);

function unavailable(reason: string) {
  console.warn('loosemouth_billing_status_unavailable', reason);
  return NextResponse.json({ error: 'Subscription status unavailable.' }, { status: 503, headers });
}

export async function GET(req: NextRequest) {
  const authorization = req.headers.get('authorization');
  if (!authorization?.startsWith('Bearer ')) {
    return NextResponse.json({ tier: 'free', authenticated: false, limit: 5 }, { headers });
  }

  try {
    const identity = await fetch(new URL('/auth/v1/user', SUPABASE_URL), {
      headers: { apikey: SUPABASE_PUBLISHABLE_KEY, Authorization: authorization },
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (identity.status === 401 || identity.status === 403) {
      return NextResponse.json({ error: 'Sign in again to verify your plan.' }, { status: 401, headers });
    }
    if (!identity.ok) return unavailable('identity_http');

    const user = await identity.json();
    if (typeof user?.id !== 'string' || !user.id.trim() || user.id.trim() !== user.id) return unavailable('identity_payload');
    const secret = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!secret) return unavailable('configuration');

    const url = new URL('/rest/v1/loosemouth_billing_entitlements', SUPABASE_URL);
    url.searchParams.set('select', entitlementFields);
    url.searchParams.set('user_id', `eq.${user.id}`);
    url.searchParams.set('limit', '1');
    const response = await fetch(url, {
      headers: { apikey: secret, Authorization: `Bearer ${secret}` },
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return unavailable('entitlement_http');

    const rows = await response.json();
    if (!Array.isArray(rows) || rows.length > 1) return unavailable('entitlement_payload');
    const row = rows[0];
    if (rows.length && (!row || !['free', 'paid', 'enhanced'].includes(row.tier)
      || !(subscriptionStatuses.has(row.subscription_status)
        || (row.tier === 'free' && row.subscription_status === null)))) {
      return unavailable('entitlement_payload');
    }

    const active = row?.subscription_status === 'active' || row?.subscription_status === 'trialing';
    const tier = active && (row.tier === 'paid' || row.tier === 'enhanced') ? row.tier : 'free';
    return NextResponse.json({
      authenticated: true,
      tier,
      status: row?.subscription_status ?? null,
      trial_end: row?.trial_end ?? null,
      current_period_end: row?.current_period_end ?? null,
      cancel_at_period_end: row?.cancel_at_period_end === true,
      limit: tier === 'enhanced' ? 300 : tier === 'paid' ? 100 : 20,
      workbench: tier === 'enhanced' ? 'full' : tier === 'paid' ? 'reports' : 'none',
    }, { headers });
  } catch (error) {
    if (error instanceof SyntaxError) return unavailable('invalid_json');
    if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
      return unavailable('timeout');
    }
    return unavailable('network');
  }
}

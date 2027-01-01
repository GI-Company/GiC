import { NextRequest, NextResponse } from 'next/server';
import { SUPABASE_PUBLISHABLE_KEY, SUPABASE_URL } from '@/lib/supabase-public';
export const runtime = 'nodejs';
const PRICE_IDS={paid:'price_1UO1qp0ULZCgUuKWA1vgyIOj',enhanced:'price_1UO1qr0ULZCgUuKWTJpXtg6S'} as const;
const subscriptionStatuses = new Set([
  'incomplete', 'incomplete_expired', 'trialing', 'active', 'past_due', 'canceled', 'unpaid', 'paused',
]);
async function user(req:NextRequest){const a=req.headers.get('authorization');if(!a?.startsWith('Bearer '))return null;const r=await fetch(`${SUPABASE_URL}/auth/v1/user`,{headers:{apikey:SUPABASE_PUBLISHABLE_KEY,Authorization:a},cache:'no-store'});if(!r.ok)return null;return r.json() as Promise<{id:string,email?:string}>;}
type Tier = keyof typeof PRICE_IDS;
const unavailable = (reason: 'configuration' | 'request' | 'payload' | 'credentials' | 'provider' | 'bind') => {
  console.warn('[billing:checkout] Subscription lookup unavailable', { reason });
  return NextResponse.json({ error: 'Unable to verify your subscription. Please try again.' }, { status: 503 });
};
const pending = () => NextResponse.json({
  error: 'Another checkout is pending. Resume your original plan or try again after it expires.',
}, { status: 423 });
const nullableText = (value: unknown) => value === null ||
  (typeof value === 'string' && value.length > 0 && value.trim() === value);

export async function POST(req: NextRequest) {
  const u = await user(req);
  if (!u?.id) return NextResponse.json({ error: 'Sign in before upgrading.' }, { status: 401 });
  const tier = (await req.json().catch(() => null))?.tier;
  if (tier !== 'paid' && tier !== 'enhanced') return NextResponse.json({ error: 'Invalid plan.' }, { status: 400 });
  const key = process.env.STRIPE_SECRET_KEY;
  const secret = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key || !secret) return unavailable('configuration');
  const headers = { apikey: secret, Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json' };
  const stripe = 'https://api.stripe.com/v1/checkout/sessions';
  const auth = { Authorization: 'Bearer ' + key };
  const options = () => ({ cache: 'no-store' as const, redirect: 'error' as const, signal: AbortSignal.timeout(10000) });
  let previous: string | null = null;
  let subscription: string | null = null;

  try {
    // At most one replacement, and only for a Stripe-confirmed terminal session.
    for (let pass = 0; pass < 2; pass++) {
      const response: Response = await fetch(SUPABASE_URL + '/rest/v1/rpc/reserve_loosemouth_checkout', {
        ...options(), method: 'POST', headers, signal: AbortSignal.timeout(5000),
        body: JSON.stringify({ p_user: u.id, p_tier: tier, p_previous: previous, p_subscription: subscription }),
      });
      if (!response.ok) return unavailable([401, 403].includes(response.status) ? 'credentials' : 'request');
      const slot = await response.json().catch(() => null);
      const rows = slot?.history;
      if (slot?.state === 'subscribed') return alreadySubscribed();
      if (slot?.state !== 'reserved' || !Array.isArray(rows) || rows.length > 1 ||
          !['paid', 'enhanced'].includes(slot.tier) || typeof slot.attempt !== 'string' ||
          !/^[0-9a-f-]{36}$/.test(slot.attempt)) return unavailable('payload');
      const existing = rows[0];
      if (rows.length && (!existing || !nullableText(existing.stripe_customer_id) ||
          (existing.subscription_status !== null && !subscriptionStatuses.has(existing.subscription_status)) ||
          !nullableText(existing.trial_started_at) ||
          (existing.trial_started_at !== null && !Number.isFinite(Date.parse(existing.trial_started_at))))) {
        return unavailable('payload');
      }
      if (['active', 'trialing'].includes(existing?.subscription_status)) return alreadySubscribed();

      const resume = slot.session !== null;
      if (resume && (typeof slot.session !== 'string' || !/^cs_[a-zA-Z0-9_]+$/.test(slot.session))) return unavailable('payload');
      if (!resume && slot.tier !== tier) return pending();
      const result: Response = resume
        ? await fetch(stripe + '/' + slot.session, { ...options(), headers: auth })
        : await fetch(stripe, {
            ...options(), method: 'POST',
            headers: { ...auth, 'Content-Type': 'application/x-www-form-urlencoded',
              'Idempotency-Key': 'loosemouth-' + slot.attempt },
            body: checkoutForm(u, tier, req.nextUrl.origin, existing),
          });
      if (!result.ok) return unavailable('provider');
      const session = await result.json();
      if (typeof session?.id !== 'string' || !/^cs_[a-zA-Z0-9_]+$/.test(session.id) ||
          (resume && session.id !== slot.session) || session.client_reference_id !== u.id ||
          session.mode !== 'subscription' || session.metadata?.tier !== slot.tier) return unavailable('provider');
      if (resume && (session.status === 'expired' || session.status === 'complete')) {
        if (session.id === previous) return pending();
        previous = session.id;
        if (session.status === 'complete' && (typeof session.subscription !== 'string' || !session.subscription)) return pending();
        subscription = session.status === 'complete' ? session.subscription : null;
        continue;
      }
      if (slot.tier !== tier) return pending();
      if (session.status !== 'open' || typeof session.url !== 'string' ||
          new URL(session.url).origin !== 'https://checkout.stripe.com') return unavailable('provider');
      if (!resume) {
        // Never expose a checkout URL until its session wins the account slot.
        const url = new URL('/rest/v1/loosemouth_checkout_slots', SUPABASE_URL);
        url.searchParams.set('user_id', 'eq.' + u.id);
        url.searchParams.set('attempt', 'eq.' + slot.attempt);
        url.searchParams.set('session_id', 'is.null');
        url.searchParams.set('select', 'session_id');
        const saved = await fetch(url, {
          ...options(), method: 'PATCH', headers: { ...headers, Prefer: 'return=representation' },
          body: JSON.stringify({ session_id: session.id }),
        });
        if (!saved.ok) return unavailable('bind');
        const bound = await saved.json();
        if (!Array.isArray(bound) || bound.length !== 1 || bound[0]?.session_id !== session.id) return pending();
      }
      return NextResponse.json({ url: session.url });
    }
    return pending();
  } catch {
    return unavailable('request');
  }
}

function alreadySubscribed() {
  return NextResponse.json({ error: 'You already have an active subscription. Manage your existing plan instead.' }, { status: 409 });
}

function checkoutForm(u: {id: string; email?: string}, tier: Tier, origin: string,
  existing?: {stripe_customer_id: string | null; trial_started_at: string | null}) {
  const form=new URLSearchParams();
  form.set('mode','subscription');
  form.set('managed_payments[enabled]','false');
  form.set('line_items[0][price]',PRICE_IDS[tier]);
  form.set('line_items[0][quantity]','1');
  form.set('client_reference_id',u.id);
  if(existing?.stripe_customer_id)form.set('customer',existing.stripe_customer_id);
  else if(u.email)form.set('customer_email',u.email);
  form.set('success_url',`${origin}/intent?billing=success&session_id={CHECKOUT_SESSION_ID}`);
  form.set('cancel_url',`${origin}/intent?billing=cancelled`);
  form.set('metadata[user_id]',u.id);
  form.set('metadata[tier]',tier);
  if (!existing?.trial_started_at) {
    form.set('subscription_data[trial_period_days]','30');
    form.set('subscription_data[trial_settings][end_behavior][missing_payment_method]','cancel');
  }
  form.set('subscription_data[metadata][user_id]',u.id);
  form.set('subscription_data[metadata][tier]',tier);
  return form;
}

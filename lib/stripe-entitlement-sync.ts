import { SUPABASE_URL } from '@/lib/supabase-public';

type Product = 'loosemouth' | 'virtual_lab';
type StripeRow = { user_id: string; stripe_subscription_id: string; [field: string]: unknown };
const fields = ['updated_at', 'tier', 'subscription_status', 'stripe_customer_id', 'stripe_subscription_id', 'current_period_end', 'cancel_at_period_end'];

// Only the stored, server-managed record can establish complimentary access.
// A checkout payload can never create a grant without a Stripe subscription ID.
export async function syncStripeEntitlement(product: Product, key: string, row: StripeRow) {
  if (typeof row.user_id !== 'string' || !row.user_id.trim() ||
      typeof row.stripe_subscription_id !== 'string' || !row.stripe_subscription_id.trim()) {
    throw new Error('Missing subscription identity');
  }
  const url = new URL('/rest/v1/' + product + '_billing_entitlements', SUPABASE_URL);
  const headers = { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' };
  const options = () => ({ cache: 'no-store' as const, redirect: 'error' as const, signal: AbortSignal.timeout(8000) });
  const read = new URL(url);
  read.searchParams.set('select', fields.join(','));
  read.searchParams.set('user_id', 'eq.' + row.user_id);
  async function lookup() {
    const response = await fetch(read, { ...options(), method: 'GET', headers });
    if (!response.ok) throw new Error('Entitlement lookup failed');
    const rows = await response.json();
    if (!Array.isArray(rows) || rows.length > 1) throw new Error('Invalid entitlement result');
    return rows;
  }

  // Activation and the webhook may race to insert the first row. Never merge
  // blindly on conflict. Read the winner once before deciding whether to update.
  let rows = await lookup();
  if (!rows.length) {
    const insert = await fetch(url, { ...options(), method: 'POST', headers, body: JSON.stringify(row) });
    if (insert.ok) return 'saved';
    if (insert.status !== 409) throw new Error('Entitlement insert failed');
    rows = await lookup();
  }

  const current = rows[0];
  if (!current || !fields.every(field => Object.hasOwn(current, field))) {
    throw new Error('Incomplete entitlement');
  }
  const topTier = product === 'loosemouth' ? 'enhanced' : 'laboratory';
  const complimentary = current.tier === topTier && current.subscription_status === 'active' &&
      current.stripe_subscription_id === null && current.current_period_end === null &&
      current.cancel_at_period_end === false;
  if (complimentary) {
    if (row.subscription_status === 'canceled' || row.subscription_status === 'incomplete_expired') return 'complimentary';
    const customer = row.stripe_customer_id;
    if (typeof customer !== 'string' || !/^cus_[a-zA-Z0-9]+$/.test(customer) ||
        (current.stripe_customer_id !== null && current.stripe_customer_id !== customer)) {
      throw new Error('Billing customer requires reconciliation');
    }

    // Keep a server-only receipt per overlapping subscription, separate from
    // Stripe's evt_ receipts. Replays and activation can arrive in either order.
    const receipt = await fetch(new URL('/rest/v1/' + product + '_stripe_events', SUPABASE_URL), {
      ...options(), method: 'POST', headers: { ...headers, Prefer: 'resolution=ignore-duplicates,return=minimal' },
      body: JSON.stringify({
        stripe_event_id: 'grant_overlap:' + row.stripe_subscription_id,
        event_type: 'gic.complimentary_subscription_overlap',
      }),
    });
    if (!receipt.ok) throw new Error('Subscription overlap recording failed');
    if (current.stripe_customer_id === customer) return 'complimentary';
  }

  // Keep Virtual Lab's existing protection against events for another subscription.
  if (product === 'virtual_lab' && current.stripe_subscription_id &&
      current.stripe_subscription_id !== row.stripe_subscription_id &&
      ['active', 'trialing'].includes(current.subscription_status)) return 'unrelated';

  // Match the precise snapshot even if another writer reused the timestamp.
  // For a grant only attach the billing portal customer, never the paid tier.
  url.searchParams.set('user_id', 'eq.' + row.user_id);
  url.searchParams.set('select', 'user_id');
  for (const field of fields) {
    const value = current[field];
    const filter = value === null ? 'is.null' : 'eq.' + value;
    url.searchParams.set(field, filter);
  }
  const update = await fetch(url, {
    ...options(), method: 'PATCH', headers: { ...headers, Prefer: 'return=representation' },
    body: JSON.stringify(complimentary ? { stripe_customer_id: row.stripe_customer_id } : row),
  });
  if (!update.ok) throw new Error('Entitlement update failed');
  const saved = await update.json();
  if (!Array.isArray(saved) || saved.length !== 1 || saved[0]?.user_id !== row.user_id) {
    throw new Error('Entitlement changed during update');
  }
  return complimentary ? 'complimentary' : 'saved';
}

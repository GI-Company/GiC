// Synthetic signed events only. Run alongside verify-conversion.cjs.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHmac, randomUUID } = require('node:crypto');
const load = require('./load-typescript.cjs');

const id = randomUUID();
const env = {
  SUPABASE_SECRET_KEY: randomUUID(), STRIPE_SECRET_KEY: randomUUID(),
  STRIPE_WEBHOOK_SECRET: randomUUID(), VLAB_STRIPE_WEBHOOK_SECRET: randomUUID(),
  VLAB_STRIPE_LABORATORY_PRICE_ID: 'price_Lab',
};
const grant = {
  user_id: id, tier: 'enhanced', subscription_status: 'active',
  stripe_subscription_id: null, current_period_end: null,
  cancel_at_period_end: false, updated_at: new Date().toISOString(),
};

function fixture(lab, current, overrides = []) {
  const metadata = lab ? { vlab_user_id: id, vlab_plan: 'laboratory' } : { user_id: id, tier: 'paid' };
  const subscription = {
    id: 'sub_old', customer: 'cus_old', status: 'canceled', metadata,
    items: { data: [{ price: { id: lab ? 'price_Lab' : 'price_1UO1qp0ULZCgUuKWA1vgyIOj',
      recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' } } }] },
  };
  const session = { mode: 'subscription', status: 'complete', client_reference_id: id,
    customer: subscription.customer, metadata, subscription: subscription.id };
  const writes = [], receipts = [];
  const network = async (input, options) => {
    const url = new URL(input);
    if (url.pathname === '/auth/v1/user') return Response.json({ id });
    if (url.pathname.startsWith('/v1/checkout/sessions/')) return Response.json(session);
    if (url.pathname === '/v1/subscriptions/sub_old') return Response.json(subscription);
    if (url.pathname.endsWith('_stripe_events')) {
      if (options.method === 'POST') receipts.push(JSON.parse(options.body));
      return Response.json([]);
    }
    assert.equal(url.pathname, '/rest/v1/' + (lab ? 'virtual_lab' : 'loosemouth') + '_billing_entitlements');
    if (overrides.length) return overrides.shift();
    if (!options.method || options.method === 'GET') {
      assert.equal(url.searchParams.get('user_id'), 'eq.' + id);
      return Response.json(current ? [current] : []);
    }
    writes.push({ method: options.method, params: url.searchParams, data: JSON.parse(options.body) });
    return Response.json([{user_id: id}]);
  };
  async function webhook(type = 'customer.subscription.deleted') {
    const object = type === 'checkout.session.completed' ? session : subscription;
    const body = JSON.stringify({id: randomUUID(), type, data: {object}});
    const t = Math.floor(Date.now()/1000);
    const signature = createHmac('sha256', lab ? env.VLAB_STRIPE_WEBHOOK_SECRET : env.STRIPE_WEBHOOK_SECRET)
      .update(t + '.' + body).digest('hex');
    const path = 'app/api/' + (lab ? 'virtual-lab/' : '') + 'billing/webhook/route.ts';
    return load(path, env, network).POST(new Request('https://example.com', {
      method: 'POST', body, headers: {'stripe-signature': 't=' + t + ',v1=' + signature},
    }));
  }
  return {webhook, network, writes, receipts, subscription};
}

for (const lab of [false, true]) {
  const tier = lab ? 'laboratory' : 'enhanced';
  test(tier + ' complimentary access survives canceled and completed Stripe events', async () => {
    const f = fixture(lab, {...grant, tier});
    assert.equal((await f.webhook()).status, 200);
    f.subscription.status = 'active';
    assert.equal((await f.webhook('checkout.session.completed')).status, 200);
    assert.equal(f.receipts.length, 2);
    assert.equal(f.writes.length, 0);
  });
  test(tier + ' Stripe-backed access still ends on cancellation', async () => {
    const f = fixture(lab, {...grant, tier, stripe_subscription_id: 'sub_old'});
    assert.equal((await f.webhook()).status, 200);
    assert.equal(f.writes.length, 1);
    assert.equal(f.writes[0].method, 'PATCH');
    assert.equal(f.writes[0].params.get('user_id'), 'eq.' + id);
    assert.equal(f.writes[0].params.get('updated_at'), 'eq.' + grant.updated_at);
    assert.equal(f.writes[0].params.get('stripe_subscription_id'), 'not.is.null');
    assert.equal(f.writes[0].data.tier, lab ? 'inactive' : 'free');
    assert.equal(f.receipts.length, 1);
  });
}

test('checkout activation cannot replace complimentary Enhanced access', async () => {
  const f = fixture(false, grant);
  f.subscription.status = 'active';
  const {POST} = load('app/api/billing/activate/route.ts', env, f.network);
  const res = await POST(new Request('https://example.com', {method: 'POST',
    headers: {authorization: 'Bearer fixture'}, body: JSON.stringify({session_id:'cs_test_abcdefghijkl'})}));
  assert.equal(res.status, 200);
  assert.equal((await res.json()).tier, 'enhanced');
  assert.equal(f.writes.length, 0);
});

test('a grant created during the first Stripe insert wins the conflict', async () => {
  const responses = [Response.json([]), new Response(null, {status: 409}), Response.json([grant])];
  const {syncStripeEntitlement} = load('lib/stripe-entitlement-sync.ts', env, async (_, options) => {
    assert.notEqual(options.headers.Prefer, 'resolution=merge-duplicates,return=minimal');
    return responses.shift();
  });
  const result = await syncStripeEntitlement('loosemouth', env.SUPABASE_SECRET_KEY,
    {user_id: id, stripe_subscription_id: 'sub_old'});
  assert.equal(result, 'complimentary');
  assert.equal(responses.length, 0);
});

test('no receipt on failed lookup or a lost conditional write', async () => {
  for (const replies of [
    [new Response(null, {status: 503})],
    [Response.json([{}])],
    [Response.json([{...grant, stripe_subscription_id: 'sub_old'}]), Response.json([])],
  ]) {
    const f = fixture(false, grant, replies);
    await assert.rejects(f.webhook(), /entitlement/i);
    assert.equal(f.receipts.length, 0);
    assert.equal(replies.length, 0);
  }
});

test('a delayed Virtual Lab event cannot replace a different active subscription', async () => {
  const f = fixture(true, {...grant, tier: 'researcher', stripe_subscription_id: 'sub_other'});
  assert.equal((await f.webhook()).status, 200);
  assert.equal(f.receipts.length, 1);
  assert.equal(f.writes.length, 0);
});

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
  stripe_customer_id: null, stripe_subscription_id: null, current_period_end: null,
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
  const writes = [], receipts = [], overlaps = [];
  function scripted(options) {
    const [method, response] = overrides.shift();
    assert.equal(options.method, method);
    return response;
  }
  const network = async (input, options) => {
    const url = new URL(input);
    if (url.pathname === '/auth/v1/user') return Response.json({ id });
    if (url.pathname.startsWith('/v1/checkout/sessions/')) return Response.json(session);
    if (url.pathname === '/v1/subscriptions/sub_old') return Response.json(subscription);
    if (url.pathname.endsWith('_stripe_events')) {
      if (options.method === 'POST') {
        const data = JSON.parse(options.body);
        if (data.event_type === 'gic.complimentary_subscription_overlap') {
          assert.equal(options.headers.Prefer, 'resolution=ignore-duplicates,return=minimal');
          overlaps.push(data.stripe_event_id);
          if (overrides.length) return scripted(options);
        } else receipts.push(data);
      }
      return Response.json([]);
    }
    assert.equal(url.pathname, '/rest/v1/' + (lab ? 'virtual_lab' : 'loosemouth') + '_billing_entitlements');
    if (!options.method || options.method === 'GET') {
      assert.equal(url.searchParams.get('user_id'), 'eq.' + id);
      if (overrides.length) return scripted(options);
      return Response.json(current ? [current] : []);
    }
    if (options.method === 'POST') assert.equal(options.headers.Prefer, undefined);
    writes.push({ method: options.method, params: url.searchParams, data: JSON.parse(options.body) });
    if (options.method === 'PATCH') {
      assert.equal(options.headers.Prefer, 'return=representation');
      assert.equal(url.searchParams.get('select'), 'user_id');
      for (const [key, value] of Object.entries(current)) {
        assert.equal(url.searchParams.get(key), value === null ? 'is.null' : 'eq.' + value, key);
      }
    }
    if (overrides.length) return scripted(options);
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
  return {webhook, network, writes, receipts, overlaps, subscription};
}

for (const lab of [false, true]) {
  const tier = lab ? 'laboratory' : 'enhanced';
  test(tier + ' complimentary access survives canceled and completed Stripe events', async () => {
    const f = fixture(lab, {...grant, tier});
    assert.equal((await f.webhook()).status, 200);
    assert.equal(f.writes.length, 0);
    assert.equal(f.overlaps.length, 0);
    f.subscription.status = 'active';
    assert.equal((await f.webhook('checkout.session.completed')).status, 200);
    assert.equal(f.receipts.length, 2);
    assert.deepEqual(f.overlaps, ['grant_overlap:sub_old']);
    assert.deepEqual(f.writes.map(w => [w.method, w.data]), [['PATCH', {stripe_customer_id: 'cus_old'}]]);
  });
  test(tier + ' trial on the linked customer needs no grant update', async () => {
    const f = fixture(lab, {...grant, tier, stripe_customer_id: 'cus_old'});
    f.subscription.status = 'trialing';
    assert.equal((await f.webhook('customer.subscription.updated')).status, 200);
    assert.deepEqual(f.overlaps, ['grant_overlap:sub_old']);
    assert.equal(f.writes.length, 0);
  });
  test(tier + ' conflicting billing customer cannot replace the portal link', async () => {
    const f = fixture(lab, {...grant, tier, stripe_customer_id: 'cus_other'});
    f.subscription.status = 'active';
    if (lab) assert.equal((await f.webhook('checkout.session.completed')).status, 500);
    else await assert.rejects(f.webhook('checkout.session.completed'), /customer/i);
    assert.equal(f.receipts.length, 0);
    assert.equal(f.writes.length, 0);
  });
  test(tier + ' Stripe-backed access still ends on cancellation', async () => {
    const f = fixture(lab, {...grant, tier, stripe_subscription_id: 'sub_old'});
    assert.equal((await f.webhook()).status, 200);
    assert.equal(f.writes.length, 1);
    assert.equal(f.writes[0].method, 'PATCH');
    assert.equal(f.writes[0].params.get('user_id'), 'eq.' + id);
    assert.equal(f.writes[0].params.get('updated_at'), 'eq.' + grant.updated_at);
    assert.equal(f.writes[0].params.get('stripe_subscription_id'), 'eq.sub_old');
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
  assert.deepEqual(f.overlaps, ['grant_overlap:sub_old']);
  assert.deepEqual(f.writes.map(w => w.data), [{stripe_customer_id: 'cus_old'}]);
});

test('a grant created during the first Stripe insert wins the conflict', async () => {
  const responses = [
    ['GET', Response.json([])], ['POST', new Response(null, {status: 409})], ['GET', Response.json([grant])],
  ];
  const f = fixture(false, grant, responses);
  assert.equal((await f.webhook()).status, 200);
  assert.equal(responses.length, 0);
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].data.stripe_subscription_id, 'sub_old');
});

test('no receipt on failed lookup or a lost conditional write', async () => {
  const paid = {...grant, stripe_subscription_id: 'sub_old'};
  for (const replies of [
    [['GET', new Response(null, {status: 503})]],
    [['GET', Response.json([{}])]],
    [['GET', Response.json([paid])], ['PATCH', Response.json([])]],
  ]) {
    const f = fixture(false, paid, replies);
    await assert.rejects(f.webhook(), /entitlement/i);
    if (f.writes.length) assert.equal(f.writes[0].data.tier, 'free');
    assert.equal(f.receipts.length, 0);
    assert.equal(replies.length, 0);
  }
});

test('failed overlap recording prevents webhook completion', async () => {
  const linked = {...grant, stripe_customer_id: 'cus_old'};
  const replies = [['GET', Response.json([linked])], ['POST', new Response(null, {status: 503})]];
  const f = fixture(false, linked, replies);
  f.subscription.status = 'active';
  await assert.rejects(f.webhook('customer.subscription.updated'), /overlap/i);
  assert.equal(f.receipts.length, 0);
  assert.equal(replies.length, 0);
});

test('a delayed Virtual Lab event cannot replace a different active subscription', async () => {
  const f = fixture(true, {...grant, tier: 'researcher', stripe_subscription_id: 'sub_other'});
  assert.equal((await f.webhook()).status, 200);
  assert.equal(f.receipts.length, 1);
  assert.equal(f.writes.length, 0);
});

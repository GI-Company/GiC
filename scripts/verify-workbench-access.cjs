const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const load = require('./load-typescript.cjs');

const env = { SUPABASE_SECRET_KEY: randomUUID() };
const lookup = (payload, status = 200) => load('lib/workbench-access.ts', env, async () => (
  Response.json(payload, { status })
)).entitlement('fixture-account');

test('unverified entitlement responses stay distinct from a verified free account', async () => {
  for (const payload of [
    {}, [null], [{ tier: 'enhanced' }], [{ tier: 'unexpected', subscription_status: 'active' }],
    [{ tier: 'enhanced', subscription_status: 'unexpected' }],
    [{ tier: 'enhanced', subscription_status: 'active' }, { tier: 'paid', subscription_status: 'active' }],
  ]) {
    assert.equal(await lookup(payload), null, JSON.stringify(payload));
  }
  assert.equal(await lookup([], 503), null);
  assert.equal(await lookup([]), 'free');
  assert.equal(await lookup([{ tier: 'free', subscription_status: null }]), 'free');
  assert.equal(await lookup([{ tier: 'paid', subscription_status: 'canceled' }]), 'free');
  assert.equal(await lookup([{ tier: 'paid', subscription_status: 'trialing' }]), 'paid');
  assert.equal(await lookup([{ tier: 'enhanced', subscription_status: 'active' }]), 'enhanced');
});

test('Virtual Lab reports a retryable error for unknown legacy access', async () => {
  for (const [legacy, expected] of [[{}, 503], [[], 403], [[{ tier: 'paid', subscription_status: 'active' }], 200]]) {
    const { GET } = load('app/api/virtual-lab/route.ts', env, async (target, options) => {
      assert.notEqual(options.method, 'POST');
      switch (new URL(target).pathname) {
        case '/auth/v1/user': return Response.json({ id: 'fixture-account' });
        case '/rest/v1/loosemouth_billing_entitlements': return Response.json(legacy);
        case '/rest/v1/virtual_lab_billing_entitlements': return Response.json([]);
        default: throw Error('Unexpected fixture request');
      }
    });
    const response = await GET(new Request('https://example.test/api/virtual-lab', {
      headers: { Authorization: 'Bearer fixture' },
    }));
    assert.equal(response.status, expected);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
});

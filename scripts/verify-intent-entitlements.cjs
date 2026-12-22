const assert = require('node:assert/strict');
const test = require('node:test');
const {NextRequest} = require('next/server');
const load = require('./load-typescript.cjs');

async function submit(billing) {
  const effects = [];
  const env = {NEXT_PUBLIC_SUPABASE_URL:'https://supabase.example', SUPABASE_SECRET_KEY:crypto.randomUUID(), GROQ_API:'fixture'};
  const fetch = async input => {
    const path = new URL(input).pathname;
    if (path === '/auth/v1/user') return Response.json({id:'fixture', email_confirmed_at:'2026-01-01'});
    if (path.endsWith('/loosemouth_billing_entitlements')) return billing();
    effects.push(path.split('/').pop());
    if (path.endsWith('/consume_inference_quota')) return Response.json([{allowed:true, remaining:1, reset_at:'2030-01-01T00:00:00Z'}]);
    if (path.endsWith('/loosemouth_usage_events')) return new Response(null, {status:201});
    throw Error('Unexpected provider request');
  };
  const route = load('app/api/intent/route.ts', env, fetch);
  const res = await route.POST(new NextRequest('https://preview.example/api/intent', {
    method:'POST', headers:{authorization:'Bearer fixture', 'content-type':'application/json'},
    body:JSON.stringify({message:'2+2', data_collection_enabled:false}),
  }));
  return {res, effects};
}

test('unverified subscriptions cannot trigger free-tier telemetry or quota', async () => {
  for (const billing of [
    () => new Response(null, {status:503}),
    () => { throw Error('offline'); },
    () => new Response('{'),
    () => Response.json({}),
    () => Response.json([null]),
    () => Response.json([{tier:'paid'}]),
    () => Response.json([{tier:'unknown', subscription_status:'active'}]),
    () => Response.json([{tier:'paid', subscription_status:'unexpected'}]),
  ]) {
    const {res, effects} = await submit(billing);
    assert.deepEqual(effects, []);
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('x-ratelimit-remaining'), null);
  }
});

test('verified subscriptions preserve opt-outs and existing free account behavior', async () => {
  for (const [rows, limit] of [
    [[], 10],
    [[{tier:'free', subscription_status:null}], 10],
    [[{tier:'paid', subscription_status:'canceled'}], 10],
    [[{tier:'paid', subscription_status:'active'}], 100],
    [[{tier:'enhanced', subscription_status:'trialing'}], 300],
  ]) {
    const {res, effects} = await submit(() => Response.json(rows));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-ratelimit-limit'), String(limit));
    assert.deepEqual(effects, rows.length > 0 && limit === 10 ? ['consume_inference_quota', 'loosemouth_usage_events'] : ['consume_inference_quota']);
  }
});

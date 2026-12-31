// Optional local integration test. Requires @electric-sql/pglite on NODE_PATH.
// Uses only disposable in-memory PostgreSQL and a simulated Stripe service.
const assert = require('node:assert/strict');
const {test} = require('node:test');
const {readFileSync} = require('node:fs');
const {PGlite} = require('@electric-sql/pglite');
const {NextRequest} = require('next/server');
const load = require('./load-typescript.cjs');

test('independent checkout handlers share one account slot across plans and retries', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  const id = '00000000-0000-4000-8000-000000000001';
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create table auth.users(id uuid primary key);
    insert into auth.users values ('${id}');
    create table public.loosemouth_billing_entitlements(user_id uuid primary key,
      stripe_customer_id text, stripe_subscription_id text, trial_started_at timestamptz, subscription_status text);
    grant select on public.loosemouth_billing_entitlements to service_role;
  `);
  await db.exec(readFileSync(require.resolve('../supabase/migrations/20261227003000_loosemouth_checkout_slots.sql'), 'utf8'));
  for (const role of ['anon', 'authenticated']) {
    await db.exec('set role ' + role);
    await assert.rejects(db.query('select public.reserve_loosemouth_checkout($1,$2)', [id,'paid']), /permission denied/);
    await assert.rejects(db.query('select * from public.loosemouth_checkout_slots'), /permission denied/);
  }
  const sessions = new Map();
  let loseResponse = true;
  const network = async (url, init) => {
    const {pathname, searchParams} = new URL(url);
    if (pathname === '/auth/v1/user') return Response.json({id});
    if (pathname === '/rest/v1/rpc/reserve_loosemouth_checkout') {
      const p = JSON.parse(init.body);
      const r = await db.query('select public.reserve_loosemouth_checkout($1,$2,$3,$4) as slot',
        [p.p_user,p.p_tier,p.p_previous,p.p_subscription]);
      return Response.json(r.rows[0].slot);
    }
    if (pathname === '/rest/v1/loosemouth_checkout_slots') {
      assert.equal(searchParams.get('session_id'), 'is.null');
      const result = await db.query(`update public.loosemouth_checkout_slots set session_id=$1
        where user_id=$2 and attempt=$3 and session_id is null returning session_id`,
        [JSON.parse(init.body).session_id,searchParams.get('user_id').slice(3),searchParams.get('attempt').slice(3)]);
      return Response.json(result.rows);
    }
    if (init.method !== 'POST') return Response.json([...sessions.values()].find(s => pathname.endsWith('/'+s.id)));
    const key = init.headers['Idempotency-Key'];
    assert.ok(key);
    if (!sessions.has(key)) sessions.set(key, {
      id:'cs_test_'+sessions.size, client_reference_id:id, mode:'subscription', status:'open',
      metadata:{tier:init.body.get('metadata[tier]')}, url:'https://checkout.stripe.com/'+sessions.size,
    });
    if (loseResponse) { loseResponse=false; throw Error('simulated disconnect'); }
    return Response.json(sessions.get(key));
  };
  const request = async tier => {
    const mockKey = 'mock';
    const env = {NEXT_PUBLIC_SUPABASE_URL:'https://database.test', STRIPE_SECRET_KEY:mockKey, SUPABASE_SECRET_KEY:mockKey};
    const {POST} = load('app/api/billing/checkout/route.ts', env, network);
    return POST(new NextRequest('https://site.test/api/billing/checkout', {
      method:'POST', headers:{authorization:'Bearer synthetic'}, body:JSON.stringify({tier}),
    }));
  };
  await db.exec('set role service_role');
  // A timed-out handler cannot publish after another attempt takes its place.
  const reserve = () => db.query('select public.reserve_loosemouth_checkout($1,$2) as slot', [id,'paid']);
  const stale = (await reserve()).rows[0].slot;
  await db.exec("update public.loosemouth_checkout_slots set created_at=now()-interval '16 minutes'");
  const fresh = (await reserve()).rows[0].slot;
  assert.notEqual(stale.attempt, fresh.attempt);
  const late = await db.query("update public.loosemouth_checkout_slots set session_id='cs_late' where attempt=$1 returning session_id", [stale.attempt]);
  assert.equal(late.rows.length,0);
  assert.equal((await request('paid')).status,503);
  const results = await Promise.all(['paid','enhanced','paid','enhanced'].map(request));
  assert.equal(sessions.size,1);
  assert.ok(results.some(r=>r.status===200));
  assert.equal(results[1].status,423);
  assert.equal(results[3].status,423);
  assert.equal((await request('paid')).status,200);
  const first = [...sessions.values()][0];
  first.status='expired';
  const next = await Promise.all(['enhanced','paid'].map(request));
  assert.equal(next.filter(r=>r.status===200).length,1);
  assert.equal(sessions.size,2);
  const second = [...sessions.values()][1];
  second.status='complete';
  second.subscription='sub_test';
  assert.equal((await request('paid')).status,423);
  await db.exec(`reset role; insert into public.loosemouth_billing_entitlements
    values ('${id}','cus_test','sub_test',now(),'active'); set role service_role;`);
  assert.equal((await request('paid')).status,409);
  await db.exec("reset role; update public.loosemouth_billing_entitlements set subscription_status='canceled'; set role service_role");
  assert.equal((await request('paid')).status,200);
  assert.equal(sessions.size,3);
});

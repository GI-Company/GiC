// Offline disposable PostgreSQL. No connection to a Supabase project.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const { createHash, randomUUID } = require('node:crypto');

test('notebook RLS, write scopes, integrity and storage budget', async () => {
  const db = new PGlite();
  try {
    const folder = path.join(__dirname, '../supabase/migrations');
    const migration = process.env.SNAPSHOT_SQL || path.join(folder,
      fs.readdirSync(folder).find(name => name.endsWith('_virtual_lab_snapshots.sql')));
    await db.exec(`
      create role anon; create role authenticated; create role service_role;
      create schema auth;
      create table auth.users (id uuid primary key);
      create function auth.uid() returns uuid language sql stable as
        $$select current_setting('request.jwt.claim.sub', true)::uuid$$;
      grant usage on schema auth to authenticated;
      create table public.virtual_lab_billing_entitlements(user_id uuid,tier text,subscription_status text);
      create table public.loosemouth_billing_entitlements(user_id uuid,tier text,subscription_status text);
      grant select on public.virtual_lab_billing_entitlements,public.loosemouth_billing_entitlements to authenticated;
      create function public.has_loosemouth_tier(required_tier text) returns boolean language sql stable as
        $$select exists(select 1 from public.loosemouth_billing_entitlements
           where user_id=auth.uid() and tier in ('paid','enhanced') and subscription_status in ('active','trialing')
           and required_tier='paid')$$;
    `);
    await db.exec(fs.readFileSync(migration,'utf8'));
    const [a,b,c] = [randomUUID(),randomUUID(),randomUUID()];
    await db.query('insert into auth.users values ($1), ($2), ($3)',[a,b,c]);
    await db.query("insert into public.virtual_lab_billing_entitlements values ($1,'researcher','trialing'),($2,'laboratory','canceled')",[a,c]);
    await db.query("insert into public.loosemouth_billing_entitlements values ($1,'enhanced','active')",[b]);
    const login = async id => {
      await db.exec('set role authenticated');
      await db.query("select set_config('request.jwt.claim.sub',$1,false)",[id]);
    };
    const query = 'select * from public.virtual_lab_snapshots';
    const insert = "insert into public.virtual_lab_snapshots(slot,project,title,body,sha256) values ($1,'Optics','First',$2,$3) returning *";
    const save = (slot, body='{"unit":"µm"}', sha=createHash('sha256').update(body).digest('hex')) =>
      db.query(insert,[slot,body,sha]);
    await db.exec('set role anon');
    await assert.rejects(db.query(query),{code:'42501'});
    await assert.rejects(save(1),{code:'42501'});
    await login(a);
    const first = (await save(1)).rows[0];
    assert.equal(first.owner_id,a);
    await assert.rejects(save(2),{code:'23505'});
    await assert.rejects(save(1,'different'),{code:'23505'});
    await assert.rejects(save(41,'outside'),{code:'23514'});
    await assert.rejects(save(2,'altered',first.sha256),{code:'23514'});
    await assert.rejects(save(2,'é'.repeat(1000001)),{code:'23514'});
    await assert.rejects(db.query("update public.virtual_lab_snapshots set title='changed'"),{code:'42501'});
    await login(b);
    assert.equal((await db.query(query)).rows.length,0);
    assert.equal((await db.query('delete from public.virtual_lab_snapshots where id=$1 returning id',[first.id])).rows.length,0);
    await assert.rejects(db.query("insert into public.virtual_lab_snapshots(owner_id) values ($1)",[a]),{code:'42501'});
    assert.equal((await save(1)).rows[0].owner_id,b);
    await login(c);
    await assert.rejects(save(1),{code:'42501'});
    await login(a);
    assert.deepEqual((await db.query(query)).rows.map(row=>row.id),[first.id]);
    await db.exec("reset role; update public.virtual_lab_billing_entitlements set subscription_status='canceled'");
    await login(a);
    assert.equal((await db.query(query)).rows.length,0);
    await assert.rejects(save(2,'revoked'),{code:'42501'});
    await login(b);
    assert.equal((await db.query('delete from public.virtual_lab_snapshots returning id')).rows.length,1);
  } finally { await db.close(); }
});

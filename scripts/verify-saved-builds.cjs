const assert = require('node:assert/strict');
const { test } = require('node:test');
const load = require('./load-typescript.cjs');

const row = {
  id: 'build', user_id: 'owner', conversation_id: null, kind: 'report',
  title: 'Findings', prompt: 'Compare', content: { markdown: 'Evidence' },
  version: 1, created_at: '2026-12-01', updated_at: '2026-12-01',
};
const client = fetch => load('lib/loosemouth-artifacts.ts', {
  NEXT_PUBLIC_SUPABASE_URL: 'https://fixture.invalid',
}, fetch);

test('saved builds distinguish a verified empty list from invalid and mismatched results', async () => {
  for (const payload of [null, {}, [null], [row, {}], [{ ...row, title: {} }],
    [{ ...row, user_id: 'other' }], [{ ...row, content: null }]]) {
    await assert.rejects(client(async () => Response.json(payload)).listArtifacts('fixture', 'owner'));
  }
  await assert.rejects(client(async () => new Response(null, { status: 204 })).listArtifacts('fixture', 'owner'));
  assert.deepEqual(await client(async () => Response.json([])).listArtifacts('fixture', 'owner'), []);
});

test('failed list reads hide backend details and only retry on request', async () => {
  let calls = 0;
  const api = client(async (url, options) => {
    assert.equal(options.method ?? 'GET', 'GET');
    assert.equal(url.searchParams.get('user_id'), 'eq.owner');
    assert.equal(options.cache, 'no-store');
    if (++calls === 1) return new Response('<html>internal marker</html>', { status: 503 });
    return Response.json([row]);
  });
  await assert.rejects(api.listArtifacts('fixture', 'owner'), /^Error: Saved builds unavailable\.$/);
  assert.equal(calls, 1);
  assert.deepEqual(await api.listArtifacts('fixture', 'owner'), [row]);
  assert.equal(calls, 2);
});

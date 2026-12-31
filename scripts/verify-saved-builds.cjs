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

const draft = { title: row.title, prompt: row.prompt, content: row.content };

test('create requires one matching receipt and never retries an ambiguous write', async () => {
  for (const payload of [[], [row, row], [null], [{}], [{ ...row, user_id: 'other' }],
    [{ ...row, kind: 'applet' }], [{ ...row, conversation_id: 'other' }],
    [{ ...row, content: {} }], [{ ...row, prompt: 'different' }], [{ ...row, version: 2 }]]) {
    let calls = 0;
    const api = client(async () => { calls++; return Response.json(payload); });
    await assert.rejects(api.createArtifact('fixture', 'owner', { ...draft, kind: 'report' }), /not be confirmed/);
    assert.equal(calls, 1);
  }
  const api = client(async () => Response.json([row], { status: 201 }));
  const saved = await api.createArtifact('fixture', 'owner', { ...draft, kind: 'report' });
  assert.equal(saved.id, row.id);
});

test('update only targets the open version and rejects stale or unrelated receipts', async () => {
  const next = { ...row, version: 2 };
  for (const payload of [[], [row], [{ ...next, id: 'other' }], [next, next]]) {
    const api = client(async () => Response.json(payload));
    await assert.rejects(api.updateArtifact('fixture', 'owner', row, draft), /not be confirmed/);
  }
  const api = client(async (url, options) => {
    assert.equal(options.method, 'PATCH');
    assert.equal(url.searchParams.get('user_id'), 'eq.owner');
    assert.equal(url.searchParams.get('id'), 'eq.build');
    assert.equal(url.searchParams.get('version'), 'eq.1');
    assert.equal(JSON.parse(options.body).version, 2);
    return Response.json([next]);
  });
  assert.equal((await api.updateArtifact('fixture', 'owner', row, draft)).version, 2);
});

test('jsonb key order does not cause unsaved changes, but file order is significant', async () => {
  const content = { files: [{ path: 'index.html', content: 'a' }, { path: 'app.js', content: 'b' }] };
  const value = { ...draft, kind: 'applet', content };
  const files = content.files.map(file => ({ content: file.content, path: file.path }));
  const api = client(async () => Response.json([{ ...row, kind: 'applet', content: { files } }]));
  const saved = await api.createArtifact('fixture', 'owner', value);
  assert.equal(JSON.stringify(saved.content), JSON.stringify(content));
  files.reverse();
  await assert.rejects(api.createArtifact('fixture', 'owner', value), /not be confirmed/);
});

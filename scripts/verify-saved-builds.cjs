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
const build = { ...draft, id: row.id, user_id: row.user_id, conversation_id: null, kind: row.kind };

test('create requires one matching receipt and never retries an ambiguous write', async () => {
  for (const payload of [[], [row, row], [null], [{}], [{ ...row, user_id: 'other' }],
    [{ ...row, kind: 'applet' }], [{ ...row, conversation_id: 'other' }],
    [{ ...row, content: {} }], [{ ...row, prompt: 'different' }], [{ ...row, version: 2 }]]) {
    let calls = 0;
    const api = client(async () => { calls++; return Response.json(payload); });
    await assert.rejects(api.createArtifact('fixture', build), /not be confirmed/);
    assert.equal(calls, 1);
  }
  const api = client(async () => Response.json([row], { status: 201 }));
  const saved = await api.createArtifact('fixture', build);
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
  const value = { ...build, kind: 'applet', content };
  const files = content.files.map(file => ({ content: file.content, path: file.path }));
  const api = client(async () => Response.json([{ ...row, kind: 'applet', content: { files } }]));
  const saved = await api.createArtifact('fixture', value);
  assert.equal(JSON.stringify(saved.content), JSON.stringify(content));
  files.reverse();
  await assert.rejects(api.createArtifact('fixture', value), /not be confirmed/);
});

test('a lost create receipt can be recovered by owner and id without another write', async () => {
  const methods = [];
  const api = client(async (url, options) => {
    methods.push(options.method ?? 'GET');
    if (options.method === 'POST') {
      assert.deepEqual(JSON.parse(options.body), build);
      throw new Error('connection interrupted');
    }
    assert.equal(url.searchParams.get('id'), 'eq.build');
    assert.equal(url.searchParams.get('user_id'), 'eq.owner');
    assert.equal(options.cache, 'no-store');
    return Response.json([row]);
  });
  await assert.rejects(api.createArtifact('fixture', build), /connection interrupted/);
  const recovered = await api.findPendingBuild('fixture', build);
  assert.equal(recovered.id, row.id);
  assert.deepEqual(methods, ['POST', 'GET']);
});

test('only a successful empty lookup permits another insert with the original id', async () => {
  for (const payload of [null, {}, [row, row], [{ ...row, id: 'unrelated' }],
    [{ ...row, user_id: 'other' }], [{ ...row, version: 2 }], [{ ...row, content: {} }]]) {
    await assert.rejects(client(async () => Response.json(payload)).findPendingBuild('fixture', build));
  }
  for (const status of [403, 503]) {
    await assert.rejects(client(async () => Response.json([], { status })).findPendingBuild('fixture', build));
  }
  assert.equal(await client(async () => Response.json([])).findPendingBuild('fixture', build), null);
  const wrong = client(async () => Response.json([{ ...row, id: 'other' }]));
  await assert.rejects(wrong.createArtifact('fixture', build), /not be confirmed/);
});

test('delete is conditional on the opened version and requires one deleted-row receipt', async () => {
  const newer = { ...row, version: 2 };
  for (const payload of [[], [newer], [row, row], [{ ...row, id: 'other' }], [{ ...row, user_id: 'other' }]]) {
    const api = client(async (url, options) => {
      assert.equal(options.method, 'DELETE');
      assert.equal(url.searchParams.get('id'), 'eq.build');
      assert.equal(url.searchParams.get('user_id'), 'eq.owner');
      assert.equal(url.searchParams.get('version'), 'eq.1');
      assert.equal(options.headers.Prefer, 'return=representation');
      return Response.json(payload);
    });
    await assert.rejects(api.deleteArtifact('fixture', 'owner', row), /not be confirmed|request rejected/);
  }
  const api = client(async () => Response.json([row]));
  await assert.doesNotReject(api.deleteArtifact('fixture', 'owner', row));
  for (const status of [403, 503]) {
    await assert.rejects(client(async () => Response.json([], { status })).deleteArtifact('fixture', 'owner', row), /not be confirmed|request rejected/);
  }
});

const assert = require('node:assert/strict');
const { test } = require('node:test');
const load = require('./load-typescript.cjs');

const report = { title: 'Results', markdown: 'Evidence' };
const files = ['index.html', 'style.css', 'app.js'].map((path, i) => ({ path, content: i ? '' : '<main>Results</main>' }));
const applet = { title: 'Results', files };
const request = (fetch, kind = 'report') =>
  load('lib/workbench-generation.ts', {}, fetch).requestGeneration(kind, { method: 'POST' });

test('lost and truncated responses warn about possible quota use without retrying', async () => {
  for (const fail of [() => { throw Error('private details'); }, () => new Response('{"private details')]) {
    let calls = 0;
    await assert.rejects(request(async () => { calls++; return fail(); }), error => {
      assert.match(error.message, /draft is unchanged.*may have counted.*Resubmitting/);
      assert.doesNotMatch(error.message, /private details/);
      return true;
    });
    assert.equal(calls, 1);
  }
});

test('an incomplete or mismatched success cannot replace a draft', async () => {
  for (const artifact of [{}, { ...report, markdown: ' ' }, applet]) {
    await assert.rejects(request(async () => Response.json({ kind: 'report', artifact })), /may have counted/);
  }
  for (const partial of [files.slice(0, 2), [null, ...files.slice(1)], [{ path: 'index.html', content: ' ' }, ...files.slice(1)]]) {
    await assert.rejects(request(async () => Response.json({ kind: 'applet', artifact: { ...applet, files: partial } }), 'applet'), /may have counted/);
  }
  await assert.rejects(request(async () => Response.json({ kind: 'applet', artifact: report })), /may have counted/);
});

test('complete drafts and explicit server errors survive response handling', async () => {
  const step = { tool: 'check_draft', status: 'completed', summary: 'Checked' };
  for (const [kind, artifact] of Object.entries({ report, applet })) {
    const result = await request(async () => Response.json({ kind, artifact, activity: [step, null] }), kind);
    assert.deepEqual(result.artifact, artifact);
    assert.deepEqual(result.activity, [step]);
  }
  for (const status of [403, 429, 502]) {
    await assert.rejects(request(async () => Response.json({ error: 'Server guidance' }, { status })), /^Error: Server guidance$/);
  }
});

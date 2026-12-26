const test = require('node:test');
const assert = require('node:assert/strict');
const { readMiniAnswer } = require('./load-typescript.cjs')('lib/intent-mini-stream.ts');

const draft = '{"text":"partial","done":false}\n';
const read = input => readMiniAnswer(new Response(input).body, () => {});

test('Mini preserves queued and partial updates and stops on the first confirmed answer', async () => {
  const bytes = new TextEncoder().encode('\n{"status":"queued"}\r\n' + draft + '{"text":"final 🧪","done":true}\n');
  const updates = [];
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
    },
    cancel() { cancelled = true; },
  });
  assert.equal(await readMiniAnswer(body, event => updates.push({ ...event })), 'final 🧪');
  assert.deepEqual(updates, [{ status: 'queued' }, { text: 'partial', done: false }]);
  assert.equal(cancelled, true);
  assert.equal(body.locked, false);
  assert.equal(await read(draft + '{"done":true,"text":""}\n'), '');
});

test('Mini never promotes progress after EOF, malformed completion or an error', async () => {
  for (const frame of [null, { done: true }, { done: true, text: 1 }, { text: 'draft', done: 'false' },
    { status: 'queued', done: true, text: 'draft' }, { text: 'x'.repeat(32001), done: true }]) {
    await assert.rejects(read(draft + JSON.stringify(frame) + '\n'), /Invalid inference response/);
  }
  await assert.rejects(read(draft), /before completion/);
  await assert.rejects(read(draft + '{"done":true,"text":"cut'), /before completion/);
  await assert.rejects(read(draft + '{"error":"Timed out","done":true,"text":"draft"}\n'), /Timed out/);
  await assert.rejects(read(draft + 'private content\n'), { message: 'Invalid inference response. Please try again.' });
  await assert.rejects(read('x'.repeat(200000)), /Invalid inference response/);
});

test('Mini reports invalid UTF-8 consistently during decoding and at EOF', async () => {
  for (const bytes of [Uint8Array.of(0xff), Uint8Array.of(0xf0, 0x9f)]) {
    await assert.rejects(read(bytes), { message: 'Invalid inference response. Please try again.' });
  }
});

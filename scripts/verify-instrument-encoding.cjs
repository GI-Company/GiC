const assert = require('node:assert/strict');
const test = require('node:test');
const { parseInstrumentBytes, instrumentSeries } = require('./load-typescript.cjs')('lib/virtual-lab-instruments.ts');

for (const [filename, source] of [
  ['units.csv', 'value,unit\n1,µC\n99,°C'],
  ['units.jsonl', '{"value":1,"unit":"µC"}\n{"value":99,"unit":"°C"}'],
]) {
  test(filename + ' rejects invalid bytes before different units collapse into one series', () => {
    const bytes = Uint8Array.from(Buffer.from(source, 'latin1'));
    assert.throws(() => parseInstrumentBytes(bytes.buffer, filename), /Re-export.*UTF-8/);
    for (const prefix of ['', '\uFEFF']) {
      const data = parseInstrumentBytes(new TextEncoder().encode(prefix + source).buffer, filename);
      assert.deepEqual(Array.from(instrumentSeries(data.readings), rows => rows[0].unit), ['µC', '°C']);
      assert.equal(data.rejected, 0);
    }
  });
}

test('valid UTF-8 retains the original parser diagnostics', () => {
  const bytes = new TextEncoder().encode('value,value\n1,2');
  assert.throws(() => parseInstrumentBytes(bytes.buffer, 'input.csv'), /Duplicate CSV column/);
});

function importCsv(text) {
  return parseInstrumentBytes(new TextEncoder().encode(text).buffer, 'data.csv');
}

for (const newline of ['\n', '\r\n']) {
  test('quoted comments cannot inject samples with ' + JSON.stringify(newline), () => {
    const csv = ['value,comment', '1,"first ""line""', '', '999,ok', 'last"', '2,ok'].join(newline);
    const data = importCsv(csv);
    assert.deepEqual(Array.from(data.readings, r => [r.value, r.time]), [[1, 0], [2, 1]]);
    assert.equal(data.rejected, 0);
  });
}

test('an unterminated field rejects one record including all remaining lines', () => {
  const data = importCsv('value,comment\n3,ok\n1,"first\n999,ok\n');
  assert.deepEqual(Array.from(data.readings, r => r.value), [3]);
  assert.equal(data.rejected, 1);
});

test('multiline labels retain their line breaks and malformed records stay isolated', () => {
  const data = importCsv('value,channel\n4,"bad\n999,ok\nend"x\n5,"A\r\nB"\n6,A');
  assert.equal(data.rejected, 1);
  assert.deepEqual(Array.from(data.readings, r => [r.value, r.channel]), [[5, 'A\r\nB'], [6, 'A']]);
});

test('the import limit counts complete records including rejected rows', () => {
  const csv = 'value,comment\n1,"a\nb"\n' + '2,ok\n'.repeat(11998) + 'bad,row\n';
  const data = importCsv(csv);
  assert.equal(data.readings.length, 11999);
  assert.equal(data.rejected, 1);
  assert.throws(() => importCsv(csv + '3,ok'), /12,000/);
  assert.throws(() => importCsv('value,"comment\n1,ok'), /header/);
});

test('a stray quote cannot reopen the same invalid field and swallow the next reading', () => {
  const data = importCsv('value,comment\n1,ok\n3,foo""\n2,ok\n4,bar" " "x\n5,ok');
  assert.deepEqual(Array.from(data.readings, r => r.value), [1, 2, 5]);
  assert.equal(data.rejected, 2);
});

test('JSONL handles flat and nested records without overlooking escaped duplicate keys', () => {
  const text = [
    '{"value":0,"unit":"V"}',
    '{"value":1,"val\\u0075e":99}',
    '{"value":2,"note":"time: 01:02","metadata":{"value":12}}',
    '{"value":3,"channel":"A:B","ch\\u0061nnel":"C"}',
    '{"value":4,"metadata":[{"value":5}],"value":6}',
    '{"val\\u0075e":7,"channel":"A:B"}',
  ].join('\n');
  const result = parseInstrumentBytes(new TextEncoder().encode(text).buffer, 'mixed.jsonl');
  assert.equal(result.rejected, 3);
  assert.deepEqual(Array.from(result.readings, r => [r.value, r.time]), [[0, 0], [2, 1], [7, 2]]);
});

test('instrument plots never combine sample indices with timestamps in one series', () => {
  const { instrumentHorizontalAxis } = require('./load-typescript.cjs')('lib/virtual-lab-instruments.ts');
  const data = importCsv('channel,value,time\nA,1,100\nB,7,0\nA,2,\nB,9,0.5\nA,3,102');
  const [mixed, timed] = instrumentSeries(data.readings);
  const axis = instrumentHorizontalAxis(mixed);
  assert.equal(axis.field, 'index');
  assert.equal(axis.missing, 1);
  assert.deepEqual(Array.from(mixed, row => row[axis.field]), [0, 2, 4]);
  assert.deepEqual(Array.from(mixed, row => row.time), [100, 2, 102]);
  assert.equal(instrumentHorizontalAxis(timed).field, 'time');
  const untimed = new TextEncoder().encode('{"value":1}\n{"value":2}');
  const fallback = instrumentHorizontalAxis(parseInstrumentBytes(untimed.buffer, 'data.jsonl').readings);
  assert.equal(fallback.field, 'index');
  assert.equal(fallback.missing, 2);
});

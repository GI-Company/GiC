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

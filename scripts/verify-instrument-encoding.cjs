const assert = require('node:assert/strict');
const test = require('node:test');
const { parseInstrumentBytes, instrumentSeries, instrumentSeriesLabel, instrumentStatistics, matchedInstrumentSeries, recordedTimeRange } = require('./load-typescript.cjs')('lib/virtual-lab-instruments.ts');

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
    assert.deepEqual(Array.from(data.readings, r => [r.value, r.time]), [[1, null], [2, null]]);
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
  assert.deepEqual(Array.from(result.readings, r => [r.value, r.time]), [[0, null], [2, null], [7, null]]);
});

test('instrument plots never combine sample indices with timestamps in one series', () => {
  const { instrumentHorizontalAxis } = require('./load-typescript.cjs')('lib/virtual-lab-instruments.ts');
  const data = importCsv('channel,value,time\nA,1,100\nB,7,0\nA,2,\nB,9,0.5\nA,3,102');
  const [mixed, timed] = instrumentSeries(data.readings);
  const axis = instrumentHorizontalAxis(mixed);
  assert.equal(axis.missing, 1);
  assert.deepEqual(Array.from(mixed, axis.coordinate), [0, 2, 4]);
  assert.deepEqual(Array.from(mixed, row => row.time), [100, null, 102]);
  assert.deepEqual(Array.from(timed, instrumentHorizontalAxis(timed).coordinate), [0, 0.5]);
  const untimed = new TextEncoder().encode('{"value":1}\n{"value":2}');
  const fallback = instrumentHorizontalAxis(parseInstrumentBytes(untimed.buffer, 'data.jsonl').readings);
  assert.equal(fallback.missing, 2);
});

test('ImportedSignal renders the selected scale in both coordinates and accessible labels', () => {
  const ts = require('typescript');
  const source = require('node:fs').readFileSync(require.resolve('../components/virtual-lab/ScientificCockpit.tsx'), 'utf8');
  const file = ts.createSourceFile('ScientificCockpit.tsx', source, ts.ScriptTarget.Latest, true);
  const plot = file.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'ImportedSignal');
  const js = ts.transpileModule(plot.getText(file), {
    compilerOptions: {jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022},
  }).outputText;
  const chart = require('node:vm').runInNewContext(js + '\nImportedSignal', {
    React: require('react'), ...require('./load-typescript.cjs')('lib/virtual-lab-instruments.ts'),
  });
  const render = require('react-dom/server').renderToStaticMarkup;
  for (const [times, label, middle, caption] of [
    [[100, '', 102], 'sample index 0 to 2', 395, '1 of 3 timestamps missing'],
    [['', '', ''], 'sample index 0 to 2', 395, 'No timestamps supplied'],
    [[0, 1, 4], 'time 0 to 4', 222.5, null],
  ]) {
    const entries = importCsv('time,value\n' + times.map((t, i) => t + ',' + i).join('\n')).readings;
    const html = render(chart({entries}));
    assert.ok(html.match(/aria-label="([^"]+)"/)[1].includes(label));
    const x = html.match(/points="([^"]+)"/)[1].split(' ').map(pair => Number(pair.split(',')[0]));
    assert.deepEqual(x, [50, middle, 740]);
    if (caption) assert.ok(html.includes(caption));
    else assert.ok(!html.includes('sample order'));
  }
});

test('large instrument plots retain interior time bounds alongside value extrema', () => {
  const { instrumentPlotSamples } = require('./load-typescript.cjs')('lib/virtual-lab-instruments.ts');
  const rows = Array.from({ length: 12000 }, (_, index) => ({
    index, time: index, value: 0, channel: 'A', unit: 'V',
  }));
  rows[5].time = 15000;
  rows[6].time = -1000;
  rows[7].value = 10;
  rows[8].value = -10;
  const plotted = instrumentPlotSamples(rows);
  assert.ok(plotted.length <= 750);
  assert.ok(plotted.every((row, i) => !i || row.index > plotted[i - 1].index));
  for (const i of [0, 5, 6, 7, 8, rows.length - 1]) assert.ok(plotted.includes(rows[i]), 'missing row ' + i);
});

test('JSONL preserves large numeric series labels before grouping readings', () => {
  for (const field of ['channel', 'sensor', 'unit', 'units']) {
    const label = field.startsWith('u') ? 'unit' : 'channel';
    const text = [
      `{"${field}":9007199254740992,"value":1}`,
      `{"metadata":{"${field}":42},"${field}" : 9007199254740993 ,"value":99}`,
      `{"${field}":"9007199254740993","value":101}`,
      `{"${field}":-9007199254740993,"value":8}`,
      `{"${field}":9007199254740993,"${field}":2,"value":42}`,
    ].join('\n');
    const data = parseInstrumentBytes(new TextEncoder().encode(text).buffer, 'sensors.jsonl');
    assert.equal(data.rejected, 1);
    const series = instrumentSeries(data.readings);
    assert.deepEqual(Array.from(series, group => [group[0][label], Array.from(group, r => r.value)]), [
      ['9007199254740992', [1]], ['9007199254740993', [99, 101]], ['-9007199254740993', [8]],
    ]);
  }
});

test('large label spelling survives escaped keys while measurements stay numeric', () => {
  const text = String.raw`{"value":1e18,"unit":42,"chann\u0065l": 9.007199254740993e15}`;
  const [row] = parseInstrumentBytes(new TextEncoder().encode(text).buffer, 'sensors.jsonl').readings;
  assert.equal(row.channel, '9.007199254740993e15');
  assert.equal(row.unit, '42');
  assert.equal(row.value, 1e18);
});

test('JSONL treats numeric identifiers as text even at rounding and overflow boundaries', () => {
  const labels = ['9007199254740991', '9007199254740991.1', '1e999', '1e-999', '0', '-0', '1.0', '1'];
  const text = labels.map(id => `{"value":1,"channel":${id}}`).concat('{"channel":1,"value":1e999}').join('\n');
  const data = parseInstrumentBytes(new TextEncoder().encode(text).buffer, 'sensors.jsonl');
  assert.equal(data.rejected, 1);
  assert.deepEqual(Array.from(data.channels), labels);
});

test('instrument imports reject nonzero readings and times that round to zero', () => {
  for (const [filename, source] of [
    ['data.csv', 'signal,t\n1e-999,2\n2,-1E-500\n"0.0001e-322",3\n-0.00e-999,0\n5e-324,1'],
    ['data.jsonl', [
      '{"signal":1e-999,"t":2}',
      String.raw`{"signal":2,"\u0074":-1E-500}`,
      '{"signal":"0.0001e-322","t":3}',
      '{"signal":-0.00e-999,"t":0,"meta":{"value":1e-999}}',
      '{"signal":5e-324,"t":1}',
    ].join('\n')],
  ]) {
    const data = parseInstrumentBytes(new TextEncoder().encode(source).buffer, filename);
    assert.equal(data.rejected, 3, filename);
    assert.deepEqual(Array.from(data.readings, r => [r.value, r.time]), [[-0, 0], [Number.MIN_VALUE, 1]]);
  }
});

test('partial CSV imports identify rejected data records without exposing cell contents', () => {
  const data = importCsv('value,time,note\n1,0,"two\nlines"\n\n  \t\nprivate,1,a\n2,bad,b\n3,2\n4,3,c\n5,4,d"');
  assert.deepEqual(JSON.parse(JSON.stringify(data.rejectionExamples)), [
    { record: 2, reason: 'Supply a numeric measurement within range.' },
    { record: 3, reason: 'Supply a numeric time within range or leave it blank.' },
    { record: 4, reason: 'Match the CSV header column count.' },
    { record: 6, reason: 'Check CSV quoting.' },
  ]);
  assert.equal(data.rejected, 4);
  assert.deepEqual(Array.from(data.readings, r => r.index), [0, 1]);
  assert.equal(importCsv('value\n1').rejectionExamples.length, 0);
});

test('JSONL rejection examples are bounded independently of the full count', () => {
  const source = ['{"value":1}', '', '  ', '{"value":1,"value":2}', '{"reading":3,"value":4}',
    'private', '[]', '{"time":1}', '{"value":9,"time":"bad"}'].join('\n');
  const data = parseInstrumentBytes(new TextEncoder().encode(source).buffer, 'input.jsonl');
  assert.equal(data.rejected, 6);
  assert.deepEqual(JSON.parse(JSON.stringify(data.rejectionExamples)), [
    { record: 2, reason: 'Remove duplicate JSONL reading fields.' },
    { record: 3, reason: 'Use one finite number or text value per field. Check for overlapping columns.' },
    { record: 4, reason: 'Check JSON syntax.' },
    { record: 5, reason: 'Use a JSON object for each reading.' },
    { record: 6, reason: 'Supply a numeric measurement within range.' },
  ]);
});

test('comparison uses exact channel and unit pairs, preserving baseline and sample order', () => {
  const a = parseInstrumentBytes(Buffer.from('channel,unit,value\nX,V,1\nY,A,2\nX,V,3'), 'a.csv');
  const b = parseInstrumentBytes(Buffer.from('channel,unit,value\nY,A,4\nX,mV,5\nX,V,6'), 'b.csv');
  const matches = matchedInstrumentSeries(a.readings, b.readings);
  assert.equal(matches.length, 2);
  assert.deepEqual(Array.from(matches[0].left, row => row.value), [1, 3]);
  assert.equal(matches[0].right[0].value, 6);
  assert.equal(matches[1].right[0].value, 4);
  assert.equal(matchedInstrumentSeries(a.readings, [b.readings[1]]).length, 0);
});

test('recorded time bounds ignore absent times, sample indices and source order', () => {
  const rows = [4, null, -1, 0, 4, 2].map((time, index) => ({time, index: 100 + index}));
  assert.deepEqual({...recordedTimeRange(rows)}, {min: -1, max: 4, timed: 5});
  assert.equal(recordedTimeRange([rows[1]]), null);
  assert.deepEqual({...recordedTimeRange([rows[3]])}, {min: 0, max: 0, timed: 1});
});

test('display labels distinguish separators, line breaks, quotes and collapsed spaces', () => {
  const pairs = [
    ['X · Y', 'V'], ['X', 'Y · V'], ['X\nY', 'V'], ['X\\nY', 'V'],
    ['X Y', 'V'], ['X  Y', 'V'], ['X\\u0020\\u0020Y', 'V'], ['X"Y', 'µV'],
    ['X\u00a0Y', 'V'], ['X\u2028Y', 'V'], ['X\u200bY', 'V'], ['XY', 'V'],
  ];
  const source = pairs.map(([channel, unit]) => JSON.stringify({channel, unit, value: 1})).join('\n');
  const {readings} = parseInstrumentBytes(Buffer.from(source), 'labels.jsonl');
  const labels = Array.from(readings, instrumentSeriesLabel);
  assert.equal(new Set(labels.map(label => label.replace(/\u200b/g, '').replace(/\s+/g, ' '))).size, pairs.length);
  assert.equal(labels[0], '"X · Y" · "V"');
  assert.equal(labels[7], '"X\\"Y" · "µV"');
  assert.deepEqual(Array.from(readings, r => [r.channel, r.unit]), pairs);
});

test('invisible format characters stay distinct in both parts of the series label', () => {
  for (const mark of ['\u061c', '\u2060', '\u200c', '\u200d', '\u00ad', '\u034f', '\u{e0061}']) {
    const annotated = 'A' + mark + 'B';
    for (const field of ['channel', 'unit']) {
      const fields = {channel: 'AB', unit: 'AB', [field]: annotated};
      const label = instrumentSeriesLabel(fields);
      assert.ok(!label.includes(mark), 'invisible character must be escaped');
      assert.notEqual(label, '"AB" · "AB"');
      assert.deepEqual(label.split(' · ').map(part => JSON.parse(part)), [fields.channel, fields.unit]);
    }
  }
});

test('series labels escape the full Unicode 17 Egyptian format range on older engines', () => {
  const label = channel => instrumentSeriesLabel({channel, unit: 'V'});
  for (let point = 0x13430; point <= 0x1343f; point++) {
    const mark = String.fromCodePoint(point);
    const displayed = label(mark);
    assert.match(displayed, /^"\\ud80d\\udc3[0-9a-f]" · "V"$/);
    assert.equal(JSON.parse(displayed.split(' · ')[0]), mark);
  }
  for (const neighbor of ['\u{1342f}', '\u{13440}']) {
    assert.equal(label(neighbor), '"' + neighbor + '" · "V"');
  }
});

test('absent labels never pool or match with literal fallback names', () => {
  const csv = 'channel,unit,value\n,,1\ndefault,unspecified,99\ndefault,,2\n,unspecified,3\n , ,5';
  const jsonl = [
    {value:1}, {sensor:'default', units:'unspecified', value:99},
    {channel:'default', value:2}, {unit:'unspecified', value:3}, {channel:null, units:' ', value:5},
  ].map(row => JSON.stringify(row)).join('\n');
  for (const [file, text] of [['lab.csv',csv], ['lab.jsonl',jsonl]]) {
    const {readings} = parseInstrumentBytes(Buffer.from(text), file);
    const groups = instrumentSeries(readings);
    assert.deepEqual(Array.from(groups, g => instrumentStatistics(g).mean), [3,99,2,3]);
    assert.deepEqual(Array.from(groups, ([r]) => instrumentSeriesLabel(r)), [
      'No channel · No unit', '"default" · "unspecified"', '"default" · No unit', 'No channel · "unspecified"',
    ]);
    assert.throws(() => instrumentStatistics(readings), /single channel/);
    assert.equal(matchedInstrumentSeries([readings[0]], readings.slice(1,4)).length, 0);
    assert.equal(matchedInstrumentSeries([readings[0]], [readings[4]]).length, 1);
    assert.notEqual(instrumentSeriesLabel(readings[0]), instrumentSeriesLabel({channel:'No channel', unit:'No unit'}));
  }
});

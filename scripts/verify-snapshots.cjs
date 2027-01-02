const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID,createHash } = require('node:crypto');
const load = require('./load-typescript.cjs');
const target = 'lib/virtual-lab-snapshots.ts';
const {encodeSnapshot,decodeSnapshot,availableSlot,differences}=load(target);
const sourceHash='a'.repeat(64);
const events=[
  {kind:'Instrument import',id:'e1',state:'UNKNOWN',summary:'CSV',time:'2026-12-25T00:00:00Z',payload:{sha256:sourceHash}},
  {kind:'Research note',id:'e2',state:'INFERRED',summary:'Trial',time:'2026-12-25T00:01:00Z',payload:{text:'Trial µ'}},
];
const data={sourceHash,rejected:1,readings:[{time:0,value:2,unit:'mV',index:0,channel:'A'}]};
test('local readings are opt-in, bound to a recorded import, and verified on reopen',async()=>{
  const local=await encodeSnapshot(' Project ','Trial',events);
  assert.equal(local.project,'Project');
  assert.equal(JSON.parse(local.body).dataset,undefined);
  assert.equal(local.sha256,createHash('sha256').update(local.body).digest('hex'));
  const saved=await encodeSnapshot('Project','Trial',events,{dataset:data});
  const copy=await decodeSnapshot(saved);
  assert.equal(copy.dataset.readings[0].value,2);
  assert.equal(copy.events[1].payload.text,'Trial µ');
  await assert.rejects(encodeSnapshot('Project','Trial',events.slice(1),{dataset:data}),/invalid/);
  await assert.rejects(decodeSnapshot({...saved,body:saved.body+' '}),/checksum/);
  await assert.rejects(decodeSnapshot({...saved,title:'Other'}),/invalid/);
  await assert.rejects(encodeSnapshot('Project','Trial',[],{dataset:data}),/invalid/);
  await assert.rejects(encodeSnapshot('Project','Trial',[{...events[0],summary:'µ'.repeat(1000000)}]),/2 MB/);
});
test('slots fill gaps and never overwrite, even at capacity',()=>{
  assert.equal(availableSlot([{slot:1},{slot:3}]),2);
  assert.throws(()=>availableSlot(Array.from({length:40},(_,i)=>({slot:i+1}))),/full/);
});
test('compare nested parameters, missing values, zeroes and changed arrays',()=>{
  const rows=differences({settings:{x:0,y:1},a:[0],b:null},{settings:{x:1,y:1},a:[2]});
  assert.equal(rows[0].field,'settings.x');
  assert.equal(rows[0].before,'0');
  assert.equal(rows[1].field,'a[0] (first change)');
  assert.equal(rows[1].before,'0');assert.equal(rows[1].after,'2');
  assert.equal(rows[2].after,'Absent');
  assert.equal(rows.length,3);
  assert.equal(differences({x:0},{x:0}).length,0);
});
test('storage uses only scoped bearer requests and fetches payloads on demand',async()=>{
  const id=randomUUID(), calls=[];
  const data=await encodeSnapshot('project','trial',events);
  const {snapshotStore}=load(target,{NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY:'test-publishable'},async(url,init)=>{
    calls.push([url,init]);
    return Response.json([{...data,id}]);
  });
  const control=new AbortController();
  const api=snapshotStore('test-token',control.signal);
  await api.list();await api.save(data,1);await api.open(id);await api.remove(id);
  assert.deepEqual(calls.map(c=>c[1].method),['GET','POST','GET','DELETE']);
  assert.ok(!calls[0][0].searchParams.get('select').includes('body'));
  assert.deepEqual(JSON.parse(calls[1][1].body),{...data,slot:1});
  assert.ok(calls[2][0].searchParams.get('select').includes('body'));
  assert.equal(calls[3][0].searchParams.get('id'),'eq.'+id);
  for(const [url,init] of calls){
    assert.equal(url.pathname,'/rest/v1/virtual_lab_snapshots');
    assert.equal(init.cache,'no-store');assert.equal(init.headers.Authorization,'Bearer test-token');
    assert.equal(init.credentials,'omit');assert.equal(init.headers.apikey,'test-publishable');
  }
  await assert.rejects(api.remove(''),/invalid/);
  await assert.rejects(api.open('bad'),/invalid/);
  control.abort(); await assert.rejects(api.list());
  assert.equal(calls.length,4);
});
test('missing, conflicting and denied saves fail without an automatic retry',async()=>{
  for (const [status,message] of [[401,/sign-in/],[403,/sign-in/],[503,/unavailable/],[200,/unavailable/]]){
    let attempts=0;
    const {snapshotStore}=load(target,{},async()=>{attempts++;return Response.json([],{status});});
    await assert.rejects(snapshotStore('test',new AbortController().signal).save({},1),message);
    assert.equal(attempts,1);
  }
});

test('a concurrent delete reports absence without claiming a confirmed deletion',async()=>{
  const {snapshotStore}=load(target,{},async()=>Response.json([]));
  assert.equal(await snapshotStore('test',new AbortController().signal).remove(randomUUID()),false);
});

test('an identical save reuses the existing copy without retrying the write', async () => {
  const data = await encodeSnapshot('Project', 'Trial', events);
  const saved = { ...data, id: randomUUID(), slot: 1, created_at: '2026-12-25T01:00:00Z' };
  for (const matches of [true, false]) {
    const methods = [];
    const { snapshotStore } = load(target, {}, async (url, init) => {
      methods.push(init.method);
      if (init.method === 'POST') return Response.json({}, { status: 409 });
      assert.ok(!url.searchParams.get('select').includes('body'));
      return Response.json(matches ? [saved] : [{ ...saved, sha256: 'b'.repeat(64) }]);
    });
    const save = snapshotStore('test', new AbortController().signal).save(data, 2);
    if (matches) {
      const result = await save;
      assert.equal(result.snapshot.id, saved.id);
      assert.deepEqual(result.existingHistory, [saved]);
    } else {
      await assert.rejects(save, /another tab/i);
    }
    assert.deepEqual(methods, ['POST', 'GET']);
  }
});

test('comparison ignores JSON key order inside arrays and deep objects', () => {
  const a = { frames: [{ gain: 1, exposure: 2 }, { gain: 3 }] };
  const b = { frames: [{ exposure: 2, gain: 1 }, { gain: 3 }] };
  assert.equal(differences(a, b).length, 0);
  assert.equal(differences(a, { frames: [b.frames[0], { gain: 4 }] })[0].field, 'frames[1] (first change)');
  assert.equal(differences(a, { frames: [...a.frames].reverse() })[0].field, 'frames[0] (first change)');
  let nestedA = { gain: 1, exposure: 2 };
  let nestedB = { exposure: 2, gain: 1 };
  for (let level = 0; level < 7; level++) {
    nestedA = { nested: nestedA };
    nestedB = { nested: nestedB };
  }
  assert.equal(differences(nestedA, nestedB).length, 0);
});

test('snapshots preserve sample order without inventing timestamps', async () => {
  const {parseInstrumentText} = load('lib/virtual-lab-instruments.ts');
  for (const [text, name] of [
    ['value,time\n1,\n2,0', 'mixed.csv'],
    ['{"value":1}\n{"value":2,"time":0}', 'mixed.jsonl'],
  ]) {
    const {readings, rejected} = parseInstrumentText(text, name);
    const saved = await encodeSnapshot('Project', 'Trial', events, {dataset:{readings, rejected, sourceHash}});
    const copy = await decodeSnapshot(saved);
    assert.deepEqual(Array.from(copy.dataset.readings, r => [r.index, r.time, r.value]),
      [[0, null, 1], [1, 0, 2]]);
  }
  for (const time of [undefined, '0', false, NaN, Infinity]) {
    const readings = [{...data.readings[0], time}];
    await assert.rejects(encodeSnapshot('Project', 'Trial', events, {dataset:{...data, readings}}), /invalid/);
  }
});

test('full snapshots retain an integrity-checked omission count without guessing for older saves', async () => {
  const retained = Array.from({length:200}, (_, i) => ({...events[1], id:String(i)}));
  const saved = await encodeSnapshot('Project','Trial',retained,{omitted:3});
  assert.equal(JSON.parse(saved.body).omitted, 3);
  assert.equal((await decodeSnapshot(saved)).omitted, 3);
  const full = await encodeSnapshot('Project','Trial',retained);
  assert.equal((await decodeSnapshot(full)).omitted, 0);
  assert.notEqual(full.sha256, saved.sha256);
  const legacy = JSON.parse(saved.body);
  delete legacy.omitted;
  const row = data => {
    const body = JSON.stringify(data);
    return {...saved, body, sha256:createHash('sha256').update(body).digest('hex')};
  };
  assert.equal((await decodeSnapshot(row(legacy))).omitted, undefined);
  await assert.rejects(decodeSnapshot({...saved, body:full.body}), /checksum/);
  for (const omitted of [-1, 1.5, '2', null, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(decodeSnapshot(row({...legacy, omitted})), /invalid/);
  }
  await assert.rejects(encodeSnapshot('Project','Trial',events,{omitted:1}), /invalid/);
});

test('unequal arrays distinguish a changed reading from a longer matching series', () => {
  function onlyChange(a, b) {
    const rows = differences(a, b);
    assert.equal(rows.length, 1);
    return rows[0];
  }
  const changed = onlyChange({peaks:[1,2]}, {peaks:[1,4,5]});
  assert.equal(changed.field, 'peaks[1] (first change)');
  assert.equal(changed.before, '2 (length 2)');
  assert.equal(changed.after, '4 (length 3)');
  const added = onlyChange([{a:1,b:2}], [{b:2,a:1},null]);
  assert.equal(added.field, '[1] (first change)');
  assert.equal(added.before, 'Absent (length 1)');
  assert.equal(added.after, 'null (length 2)');
  const removed = onlyChange([0], []);
  assert.equal(removed.before, '0 (length 1)');
  assert.equal(removed.after, 'Absent (length 0)');
});

test('only ambiguous legacy series are withheld from automatic comparison', async () => {
  const {comparableReadings} = load(target);
  const readings = [['default','V'], ['A','unspecified'], ['A','V'], ['unspecified','default']]
    .map(([channel, unit], index) => ({channel, unit, index, value:index, time:null}));
  async function roundTrip(dataset) {
    const saved = await encodeSnapshot('Project', 'Labels', events, {dataset});
    const copy = await decodeSnapshot(saved);
    assert.equal(copy.body, saved.body);
    assert.deepEqual(JSON.parse(JSON.stringify(copy.dataset)), dataset);
    return Array.from(comparableReadings(copy.dataset), row => row.index);
  }
  const legacy = {...data, readings};
  assert.deepEqual(await roundTrip(legacy), [2,3]);
  const current = {...legacy, labelEncoding:'empty-for-missing',
    readings:[...readings, {channel:'', unit:'', index:4, value:1, time:null}]};
  assert.deepEqual(await roundTrip(current), [0,1,2,3,4]);
  await assert.rejects(roundTrip({...legacy, labelEncoding:'unknown'}), /invalid/);
});

const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),assert=require('node:assert/strict'),{test}=require('node:test'),ts=require('typescript');
const root=path.resolve(__dirname,'..');
function harness({token='hf_test_private',allowed=true,configured=true,onClaim}={}) {
  const cache=new Map(), h={calls:[],quota:0,fetch:async()=>{throw Error('Unexpected fetch');}};
  h.load=name=>{
    if(name==='@/lib/workbench-access')return {consumeWorkbenchQuota:async()=>{h.quota++;onClaim?.();return configured ? {allowed} : null;}};
    if(!name.startsWith('@/')&&!name.startsWith('lib/')&&!name.startsWith('app/'))return require(name);
    const file=path.join(root,name.replace(/^@\//,'')+'.ts');if(cache.has(file))return cache.get(file);
    const exports={};cache.set(file,exports);
    vm.runInNewContext(ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,
      {exports,require:h.load,process:{env:{HF_TOKEN:token}},URL,AbortSignal,AbortController,TextEncoder,TextDecoder,ReadableStream,Response,setTimeout,clearTimeout,console:{warn:(...args)=>(h.warnings??=[]).push(args)},fetch:(...args)=>{h.calls.push(args);return h.fetch(...args);}}, {filename:file});return exports;
  };return h;
}
const {NextRequest}=require('next/server');
const payload={message:'Hello',checkpoint:'facts500'};
function req(body=payload,origin='https://gic.test',signal){return new NextRequest('https://gic.test/api/intent/mini',{method:'POST',signal,headers:{origin,'content-type':'application/json','x-forwarded-for':'192.0.2.1'},body:JSON.stringify(body)});}
function stream(parts){const enc=new TextEncoder();return new ReadableStream({start(c){for(const p of parts)c.enqueue(typeof p==='string'?enc.encode(p):p);c.close();}});}
function upstream(h,parts){h.fetch=async(_url,init)=>init.method==='POST'?Response.json({event_id:'abc123'}):new Response(stream(parts),{headers:{'content-type':'text/event-stream'}});}
test('both checkpoints send private HF auth on POST and GET and stream cumulative Unicode text',async()=>{
  for(const checkpoint of ['facts500','sft1000']){
    const h=harness();upstream(h,['event: heartbeat\ndata: null\n\n','event: generating\ndata: ["Hi"]\n\n','event: complete\ndata: ["Hi 🧪"]\n\n']);
    const r=await h.load('app/api/intent/mini/route').POST(req({...payload,checkpoint}));assert.equal(r.status,200);
    const output=await r.text(),events=output.trim().split('\n').map(JSON.parse);
    assert.equal(events.at(-1).text,'Hi 🧪');assert.equal(events.at(-1).done,true);assert.equal(h.calls.length,2);
    for(const [url,init] of h.calls){assert.equal(init.headers.Authorization,'Bearer hf_test_private');assert.ok(!url.includes('hf_test_private'));}
    const submitted=JSON.parse(h.calls[0][1].body);assert.deepEqual(submitted.data,['Hello',0.45,25,96,checkpoint]);assert.equal(submitted.session_hash,undefined,'Gradio /call must own its session ID so completed jobs remain retrievable');assert.ok(!h.calls[0][1].body.includes('hf_test_private'));assert.ok(!output.includes('hf_test_private'));
  }
});
test('coalescing valid research updates does not truncate the final answer', async () => {
  const updates = Array.from({length:128}, (_, i) => {
    const event = i === 127 ? 'complete' : 'generating';
    return `event: ${event}\ndata: ${JSON.stringify(['research result '.repeat(i + 1)])}\n\n`;
  });
  const combined = updates.join('');
  assert.ok(combined.length > 100_000);
  for (const parts of [updates, [combined]]) {
    const h = harness();
    upstream(h, parts);
    const result = await h.load('app/api/intent/mini/route').POST(req());
    const events = (await result.text()).trim().split('\n').map(JSON.parse);
    assert.equal(events[0].status, 'queued');
    assert.equal(events.length, updates.length + 1);
    assert.equal(events.at(-1).done, true);
    assert.equal(events.at(-1).text, 'research result '.repeat(128));
  }
});

test('malformed upstream UTF-8 never becomes an exportable INTENT answer', async () => {
  for (const event of ['complete', 'generating']) {
    const h = harness();
    upstream(h, [
      `event: ${event}\ndata: ["private partial `,
      Uint8Array.of(0xe2), Uint8Array.of(0xff), '"]\n\n',
      'event: complete\ndata: ["later answer"]\n\n',
    ]);
    const result = await h.load('app/api/intent/mini/route').POST(req());
    const frames = (await result.text()).trim().split('\n').map(JSON.parse);
    assert.deepEqual(h.warnings, [['[intent-mini] Invalid UTF-8 in Hugging Face inference stream.']]);
    assert.deepEqual(frames, [
      {status: 'queued'},
      {error: 'Hugging Face inference is temporarily unavailable. Please try again shortly.'},
    ]);
  }
});

test('valid UTF-8 encoding of a literal replacement character remains valid output', async () => {
  const h = harness();
  upstream(h, ['event: complete\ndata: ["literal \uFFFD"]\n\n']);
  const result = await h.load('app/api/intent/mini/route').POST(req());
  const frames = (await result.text()).trim().split('\n').map(JSON.parse);
  assert.deepEqual(frames.at(-1), {text: 'literal \uFFFD', done: true});
});

test('stream limits cover multiline separators and unterminated lines across reads', async () => {
  const {gradioEvents} = harness().load('lib/intent-hf-stream');
  const data = 'data: ' + 'x'.repeat(50_000) + '\n';
  for (const parts of [[data, data, '\n'], ['x'.repeat(60_000), 'x'.repeat(40_001)]]) {
    const body = stream(parts);
    await assert.rejects(gradioEvents(body).next(), /Oversized inference event/);
    assert.equal(body.locked, false);
  }
});

test('SSE handles arbitrary byte splits, CRLF and UTF-8 boundaries',async()=>{
  const bytes=new TextEncoder().encode('event: generating\r\ndata: ["🧪"]\r\n\r\nevent: complete\ndata: ["done"]\n\n');
  const parts=Array.from(bytes,b=>new Uint8Array([b]));const events=[];
  for await(const event of harness().load('lib/intent-hf-stream').gradioEvents(stream(parts)))events.push(event);
  assert.equal(events.length,2);assert.equal(JSON.parse(events[0].data)[0],'🧪');assert.equal(events[1].event,'complete');
});
test('missing tokens, cross-origin requests and invalid inputs never consume shared HF quota',async()=>{
  const missing=harness({token:''});assert.equal((await missing.load('app/api/intent/mini/route').POST(req())).status,503);assert.equal(missing.quota,0);
  const h=harness(),route=h.load('app/api/intent/mini/route');assert.equal((await route.POST(req(payload,'https://evil.test'))).status,403);
  for(const change of [{checkpoint:'unknown'},{temperature:11},{topK:1.2},{maxTokens:129},{message:'x'.repeat(8001)}])assert.equal((await route.POST(req({...payload,...change}))).status,400);
  assert.equal(h.quota,0);assert.equal(h.calls.length,0);
});
test('persistent quota denies exhausted callers and unconfigured deployments before inference',async()=>{
  for(const [config,status] of [[{allowed:false},429],[{configured:false},503]]){const h=harness(config);assert.equal((await h.load('app/api/intent/mini/route').POST(req())).status,status);assert.equal(h.calls.length,0);}
});
test('serialized prompt size does not cut the documented 8000-character allowance', async () => {
  const h = harness();
  upstream(h, ['event: complete\ndata: ["ok"]\n\n']);
  const message = '繁'.repeat(8000);
  const request = new NextRequest('https://gic.test/api/intent/mini', {
    method: 'POST',
    headers: {origin: 'https://gic.test', 'content-type': 'application/json'},
    body: '{"checkpoint":"facts500","message":"' + '\\u7e41'.repeat(8000) + '"}',
  });
  const response = await h.load('app/api/intent/mini/route').POST(request);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /"done":true/);
  assert.equal(JSON.parse(h.calls[0][1].body).data[0], message);
  assert.equal(h.quota, 1);
});

test('oversized streamed research requests are stopped before quota or inference', async () => {
  for (const declared of [false, true]) {
    const h = harness();
    let canceled = false;
    const body = new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(declared ? 1 : 50_000)); },
      cancel() { canceled = true; },
    });
    const headers = {origin: 'https://gic.test', 'content-type': 'application/json'};
    if (declared) headers['content-length'] = '50000';
    const request = new NextRequest('https://gic.test/api/intent/mini', {
      method: 'POST', duplex: 'half', headers, body,
    });
    const response = await h.load('app/api/intent/mini/route').POST(request);
    assert.equal(response.status, 413);
    assert.equal(canceled, true);
    assert.equal(h.quota, 0);
    assert.equal(h.calls.length, 0);
  }
});
test('origin validation supports incoming custom hostnames without allowing other origins',async()=>{
  const h=harness({token:''}),route=h.load('app/api/intent/mini/route');
  const request=new NextRequest('http://localhost:3012/api/intent/mini',{method:'POST',headers:{host:'127.0.0.1:3012',origin:'http://127.0.0.1:3012','content-type':'application/json'},body:JSON.stringify(payload)});
  assert.equal((await route.POST(request)).status,503);
});
test('upstream quota and authentication errors are safe and never echo credentials',async()=>{
  for(const status of [401,403,429]){const h=harness();h.fetch=async()=>new Response('hf_test_private',{status});const r=await h.load('app/api/intent/mini/route').POST(req());assert.equal(r.status,status===429?429:502);const body=await r.text();assert.match(body,status===429?/quota/:/authentication/);assert.ok(!body.includes('hf_test_private'));}
  const h=harness();upstream(h,['event: error\ndata: "ZeroGPU quota exceeded hf_test_private"\n\n']);const text=await (await h.load('app/api/intent/mini/route').POST(req())).text();assert.match(text,/quota/);assert.ok(!text.includes('hf_test_private'));
});
test('truncated or malformed upstream streams surface errors instead of successful completion',async()=>{
  for(const parts of [['event: generating\ndata: ["partial"]\n\n'],['event: complete\ndata: invalid\n\n']]){const h=harness();upstream(h,parts);const text=await (await h.load('app/api/intent/mini/route').POST(req())).text();assert.match(text,/"error"/);assert.ok(!text.includes('"done":true'));}
});
test('disconnect aborts the upstream fetch',async()=>{
  const h=harness();let signal;h.fetch=async(_url,init)=>{signal=init.signal;return init.method==='POST'?Response.json({event_id:'abc'}):new Response(new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('event: heartbeat\ndata: null\n\n'));},cancel(){}}));};
  const r=await h.load('app/api/intent/mini/route').POST(req());await r.body.cancel();assert.equal(signal.aborted,true);
});

test('INTENT Mini delivers a completed answer with CR-only SSE boundaries', async () => {
  const h = harness();
  upstream(h, ['event: generating\rdata: ["a"]\r\r', 'event: complete\rdata: ["ab"]\r', '\r']);
  const result = await h.load('app/api/intent/mini/route').POST(req());
  const frames = (await result.text()).trim().split('\n').map(JSON.parse);
  assert.deepEqual(frames.at(-1), {text: 'ab', done: true});
});

test('SSE line limit excludes delimiters even for split CRLF', async () => {
  const {gradioEvents} = harness().load('lib/intent-hf-stream');
  const line = 'data: ' + 'x'.repeat(99_994);
  const body = stream([line + '\r', '', '\n\r\n']);
  const events = [];
  for await (const event of gradioEvents(body)) events.push(event);
  assert.deepEqual(events.map(event => event.data.length), [99_994]);
  await assert.rejects(gradioEvents(stream([line + 'x\r\r'])).next(), /Oversized/);
});

test('a canceled studio request never claims a turn or starts inference',async()=>{
  const controller=new AbortController();
  const request=req(payload,undefined,controller.signal);
  controller.abort();
  const h=harness();
  const result=await h.load('app/api/intent/mini/route').POST(request);
  assert.equal(h.quota,0);
  assert.equal(h.calls.length,0);
  assert.equal(result.status,499);
});

test('disconnect during the quota check does not submit an HF job',async()=>{
  const controller=new AbortController();
  const h=harness({onClaim:()=>controller.abort()});
  const result=await h.load('app/api/intent/mini/route').POST(req(payload,undefined,controller.signal));
  assert.equal(h.quota,1);
  assert.equal(h.calls.length,0);
  assert.equal(result.status,499);
});

test('studio accepts JSON with parameters but rejects lookalike media types before quota',async()=>{
  const h=harness({allowed:false});
  const route=h.load('app/api/intent/mini/route');
  const request=req();
  request.headers.set('content-type','application/jsonp');
  assert.equal((await route.POST(request)).status,415);
  assert.equal(h.quota,0);
  const valid=req();
  valid.headers.set('content-type','Application/JSON; charset=utf-8');
  assert.equal((await route.POST(valid)).status,429);
  assert.equal(h.quota,1);
  assert.equal(h.calls.length,0);
});

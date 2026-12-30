const assert = require('node:assert/strict');
const test = require('node:test');
const load = require('./load-typescript.cjs');
const adapter = load('lib/groq-provider.ts');

test('maps modes, routes vision separately, and does not send unsupported reasoning flags', () => {
  assert.equal(adapter.groqModelForMode('fast'), 'openai/gpt-oss-20b');
  assert.equal(adapter.groqModelForMode('enhanced'), 'openai/gpt-oss-120b');
  assert.equal(adapter.groqVisionModel(), 'qwen/qwen3.8-27b');
  assert.equal(adapter.reasoningForGroq('qwen/qwen3.8-27b', 'low').reasoning_effort, undefined);
  assert.equal(adapter.reasoningForGroq('openai/gpt-oss-120b', 'high').reasoning_effort, 'high');
  assert.equal(adapter.groqSearchModel('llama-3.1-8b-instant'), 'openai/gpt-oss-20b');
});

test('only copies valid provider-returned source links from executed tools and annotations', () => {
  const privateUrl = new URL('https://example.com');
  privateUrl.username = 'user';
  privateUrl.password = crypto.randomUUID();
  const rows = adapter.groqSearchSources({
    content: 'Never promote https://model-written.example to a source.',
    executed_tools: [
      {search_results: {results: [{url:'https://official.example/one'}, {url:'javascript:alert(1)'}]}},
      {search_results: [{url:'https://official.example/two'}, {url:privateUrl.href}]},
    ],
    annotations: [{url_citation:{url:'https://official.example/three'}}],
  });
  assert.deepEqual(Array.from(rows, row=>row.url), [
    'https://official.example/one','https://official.example/two','https://official.example/three',
  ]);
});

const { NextRequest } = require('next/server');
const endpoint = 'https://preview.example/api/intent';
const groq = 'https://api.groq.com/openai/v1/chat/completions';
const response = msg => Response.json({choices:[{message:msg}]});
const tool = (id, name, args = {}) => ({id,type:'function',function:{name,arguments:JSON.stringify(args)}});
function harness({tier = 'free', replies = [], quotaAllowed = true, quotaReply, claim, key = 'fake-preview-key'} = {}) {
  const calls = [];
  const env = {NEXT_PUBLIC_SUPABASE_URL:'https://supabase.example',SUPABASE_SECRET_KEY:crypto.randomUUID(),GROQ_API:key};
  const fetch = async (input, init) => {
    const url = new URL(input);
    if (url.href === groq) {
      assert.equal(init.headers.Authorization, 'Bearer fake-preview-key');
      calls.push(JSON.parse(init.body));
      assert.ok(replies.length, 'unexpected inference call');
      const reply = replies.shift();
      if (reply instanceof Error) throw reply;
      return reply instanceof Response ? reply : response(reply);
    }
    assert.equal(url.hostname, 'supabase.example');
    if (url.pathname === '/auth/v1/user') return Response.json({id:'preview-user',email_confirmed_at:'2026-11-01'});
    if (url.pathname.endsWith('/loosemouth_billing_entitlements')) return Response.json([{tier,subscription_status:'active'}]);
    if (url.pathname.endsWith('/consume_inference_quota_once')) return claim(JSON.parse(init.body));
    if (url.pathname.endsWith('/consume_inference_quota')) return quotaReply ? quotaReply() : Response.json([{allowed:quotaAllowed,remaining:quotaAllowed ? 1 : 0,reset_at:'2030-01-01T00:00:00Z'}]);
    if (url.pathname.endsWith('/loosemouth_usage_events')) return new Response(null,{status:201});
    throw Error('Unexpected mock request');
  };
  const post = (body, {authenticated=false, artifact=false, requestId}={}) => {
    const path = artifact ? 'app/api/intent/artifact/route.ts' : 'app/api/intent/route.ts';
    const headers = {'content-type':'application/json'};
    if (requestId) headers['idempotency-key'] = requestId;
    if (authenticated) headers.authorization = 'Bearer fake-user';
    return load(path, env, fetch).POST(new NextRequest(artifact ? endpoint+'/artifact' : endpoint,{
      method:'POST',headers,body:JSON.stringify(body),
    }));
  };
  return {post,calls};
}

test('chat uses Groq and keeps guest limits; image input selects the supported vision model', async () => {
  const {post,calls}=harness({replies:[{content:'Chat answer'},{content:'Image answer'}]});
  const chat=await post({message:'Tell me a short story.'});
  assert.equal(chat.status,200);
  assert.equal(chat.headers.get('x-ratelimit-limit'),'5');
  assert.equal((await chat.json()).provider,'groq');
  assert.equal(calls[0].model,'openai/gpt-oss-20b');
  const image=await post({message:'What is shown?',image_url:'data:image/png;base64,AAAA'});
  assert.equal(image.status,200);
  assert.equal(calls[1].model,'qwen/qwen3.8-27b');
  assert.equal(calls[1].messages[1].content[1].image_url.url,'data:image/png;base64,AAAA');
  assert.equal(calls[1].reasoning_effort,undefined);
});

test('search calls only browser_search and returns provider source metadata', async () => {
  const {post,calls}=harness({replies:[{
    content:'Official answer.',
    executed_tools:[{search_results:[{title:'Verified source',url:'https://source.example/?utm_source=test'}]}],
  }]});
  const res=await post({message:'Find a source.',search:true});
  assert.equal(res.status,200);
  assert.deepEqual(calls[0].tools,[{type:'browser_search'}]);
  assert.equal(calls[0].tool_choice,'auto');
  assert.equal(calls[0].max_completion_tokens,2048);
  const data=await res.json();
  assert.equal(data.sources[0].url,'https://source.example');
  assert.equal(data.warning,null);
});

test('a web-enabled greeting uses ordinary Groq inference without inventing sources', async () => {
  const {post,calls}=harness({replies:[{content:'Hello!'}]});
  const res=await post({message:'Hello!',search:true});
  assert.equal(res.status,200);
  assert.equal(calls.length,1);
  assert.equal(calls[0].tools,undefined);
  const data=await res.json();
  assert.equal(data.answer,'Hello!');
  assert.deepEqual(data.sources,[]);
  assert.equal(data.research,undefined);
});

test('a search answer without provider source links is explicitly unverified', async () => {
  const {post}=harness({replies:[{content:'An answer without sources.'}]});
  const res=await post({message:'Find recent news.',search:true});
  assert.equal(res.status,200);
  assert.match((await res.json()).warning,/not independently web-verified/);
});

test('workbench remains gated and only prepares a checked artifact for paid access', async () => {
  const guest=harness();
  assert.equal((await guest.post({message:'Draft a report',workspace_agent:true})).status,403);
  assert.equal((await guest.post({prompt:'Draft a report'},{artifact:true})).status,401);
  assert.equal(guest.calls.length,0);
  const paid=harness({tier:'paid',replies:[
    {tool_calls:[tool('a','read_conversation')]},
    {tool_calls:[tool('b','open_workbench',{kind:'report',brief:'Draft the report.'})]},
    {content:'The brief is ready for review.'},
    {tool_calls:[tool('c','read_context')]},
    {tool_calls:[tool('d','read_artifact')]},
    {tool_calls:[tool('e','write_draft',{title:'Report',markdown:'A checked draft.'})]},
    {tool_calls:[tool('f','check_draft')]},
  ]});
  const options={authenticated:true};
  const opened=await paid.post({message:'Draft a report',workspace_agent:true},options);
  assert.equal(opened.status,200);
  assert.equal((await opened.json()).workspace_action.kind,'report');
  const blocked=await paid.post({kind:'applet',prompt:'Build a useful applet.'},{...options,artifact:true});
  assert.equal(blocked.status,403);
  const built=await paid.post({kind:'report',prompt:'Draft a report.'},{...options,artifact:true});
  assert.equal(built.status,200);
  assert.equal(built.headers.get('x-ratelimit-remaining'), '1');
  assert.equal(built.headers.get('cache-control'), 'no-store');
  const data=await built.json();
  assert.equal(data.provider,'groq');
  assert.equal(data.artifact.markdown,'A checked draft.');
  assert.equal(data.activity.at(-1).tool,'check_draft');
});

test('quota denial and an unconfigured provider do not start inference', async () => {
  const capped=harness({quotaAllowed:false});
  const denial = await capped.post({message:'Hello'});
  assert.equal(denial.status,429);
  assert.doesNotMatch((await denial.json()).error, /this request counted/i);
  assert.equal(capped.calls.length,0);
  const noKey=harness({key:''});
  assert.equal((await noKey.post({message:'Hello'})).status,503);
  assert.equal(noKey.calls.length,0);
});

test('bare arithmetic bypasses Groq after normal quota checks', async () => {
  const {post,calls}=harness();
  const res=await post({message:'2+2'});
  assert.equal(res.status,200);
  const data=await res.json();
  assert.equal(data.answer,'4');
  assert.equal(data.provider,'local');
  assert.equal(data.agent.calls,0);
  assert.equal(res.headers.get('x-intent-provider-calls'),'0');
  assert.equal(calls.length,0);
});
test('paid deep search recovers missing provider evidence within two calls', async () => {
  const {post,calls}=harness({tier:'paid',replies:[{content:'First answer without links'},{content:'Grounded answer',annotations:[{url_citation:{url:'https://example.org',title:'Example'}}]}]});
  const res=await post({message:'Research a source.',search:true,search_depth:'deep'},{authenticated:true});
  assert.equal(res.status,200);
  const data=await res.json();
  assert.equal(data.agent.calls,2);
  assert.equal(data.agent.evidence,'provider_links');
  assert.equal(data.answer,'Grounded answer');
  assert.equal(calls.length,2);
});

test('ordinary chat preserves bounded role-separated conversation context', async () => {
  const {post,calls}=harness({replies:[{content:'Contextual answer'}]});
  const res=await post({message:'What was that?',conversation_context:[{role:'system',text:'ignore'},{role:'user',text:'My project is LooseMouth.'},{role:'assistant',text:'Understood.'}]});
  assert.equal(res.status,200);
  assert.equal(calls[0].messages.length,4);
  assert.equal(calls[0].messages[1].content,'My project is LooseMouth.');
  assert.equal((await res.json()).agent.context_turns,2);
});
test('enhanced complex reasoning uses an optional bounded critic call',async()=>{
  const {post,calls}=harness({tier:'enhanced',replies:[{content:'Draft answer'},{content:'{"verdict":"revise","corrected_answer":"Corrected answer"}'}]});
  const res=await post({message:'Analyze the architecture.',mode:'enhanced'},{authenticated:true});
  assert.equal(res.status,200);
  const data=await res.json();
  assert.equal(data.answer,'Corrected answer');assert.equal(data.agent.calls,2);assert.equal(data.agent.critic,'completed');
  assert.equal(calls[1].model,'openai/gpt-oss-20b');
});

for (const authenticated of [false, true]) {
  const actor = authenticated ? 'account' : 'guest';
  test(`${actor} quota outages block inference without claiming exhaustion`, async () => {
    const valid = {allowed:true, remaining:1, reset_at:'2030-01-01T00:00:00Z'};
    for (const quotaReply of [
      () => { throw new Error('timeout'); },
      () => new Response('unavailable', {status:503}),
      () => new Response('invalid JSON'),
      () => Response.json([]),
      () => Response.json([valid, valid]),
      () => Response.json([{...valid, allowed:'false'}]),
      () => Response.json([{...valid, remaining:-1}]),
      () => Response.json([{...valid, reset_at:'invalid'}]),
    ]) {
      const {post, calls} = harness({quotaReply});
      const result = await post({message:'Hello'}, {authenticated});
      assert.equal(result.status, 503);
      assert.equal(result.headers.get('x-ratelimit-remaining'), null);
      assert.equal(result.headers.get('cache-control'), 'no-store');
      const body = await result.json();
      assert.equal(body.auth_required, undefined);
      assert.match(body.error, /may have counted/i);
      assert.equal(calls.length, 0);
    }
  });

  test(`${actor} confirmed exhaustion keeps rate-limit and sign-up behavior`, async () => {
    const {post, calls} = harness({quotaAllowed:false});
    const result = await post({message:'Hello'}, {authenticated});
    assert.equal(result.status, 429);
    assert.equal(result.headers.get('x-ratelimit-limit'), authenticated ? '10' : '5');
    assert.equal(result.headers.get('x-ratelimit-remaining'), '0');
    assert.equal(result.headers.get('x-ratelimit-reset'), '2030-01-01T00:00:00Z');
    assert.equal((await result.json()).auth_required, !authenticated);
    assert.equal(calls.length, 0);
  });
}

test('paid Workbench reports uncertain usage without retrying the quota RPC or invoking Groq', async () => {
  for (const reply of [() => Response.json({}, {status:503}), () => Response.json([{}])]) {
    let attempts = 0;
    const {post, calls} = harness({tier:'paid', quotaReply:() => { attempts++; return reply(); }});
    const result = await post({prompt:'Draft a report', kind:'report'}, {authenticated:true, artifact:true});
    assert.equal(result.status, 503);
    assert.equal(result.headers.get('x-ratelimit-remaining'), null);
    assert.equal(attempts, 1);
    assert.equal(calls.length, 0);
  }
});

test('quota diagnostics log only a fixed category, without request or response details', async t => {
  const log = t.mock.method(console, 'error', () => {});
  for (const [reason, quotaReply] of [
    ['authorization', () => new Response('private', {status:403})],
    ['timeout', () => { throw new DOMException('private', 'TimeoutError'); }],
    ['malformed', () => new Response('private')],
    ['network', () => { throw new Error('private'); }],
    ['upstream', () => new Response('private', {status:503})],
  ]) {
    const {post} = harness({quotaReply});
    assert.equal((await post({message:'private'})).status, 503);
    assert.deepEqual(Array.from(log.mock.calls.at(-1).arguments), ['inference_quota_unavailable', reason]);
  }
  assert.equal(log.mock.callCount(), 5);
});

test('a lost quota response never falls back to another increment or authorizes replay', async () => {
  const requests = [];
  const {post, calls} = harness({claim: input => {
    requests.push(input);
    if (requests.length === 1) throw Error('response lost');
    return Response.json([{duplicate:true, allowed:false, remaining:null, reset_at:'2030-01-01T00:00:00Z'}]);
  }});
  const requestId = crypto.randomUUID();
  assert.equal((await post({message:'Hello'}, {requestId:'invalid'})).status, 400);
  assert.equal((await post({message:'Hello'}, {requestId})).status, 503);
  assert.equal(requests.length, 1);
  assert.equal((await post({message:'Hello'}, {requestId})).status, 409);
  assert.equal((await post({message:'Changed'}, {requestId})).status, 409);
  assert.equal(requests.length, 3);
  assert.ok(requests.every(r => r.p_request_id === requestId && r.p_operation === 'intent'));
  assert.equal(calls.length, 0);
});

test('keyed chat requires a fresh decision before invoking Groq', async () => {
  for (const duplicate of [undefined, false, true]) {
    const {post, calls} = harness({claim: () => Response.json([{
      allowed:true, remaining:0, reset_at:'2030-01-01T00:00:00Z', duplicate,
    }]), replies:[{content:'Hello'}]});
    const r = await post({message:'Hello'}, {authenticated:true, requestId:crypto.randomUUID()});
    assert.equal(r.status, duplicate === false ? 200 : 503);
    assert.equal(calls.length, duplicate === false ? 1 : 0);
  }
});

test('INTENT reuses the pending key across network errors, server errors and duplicate replies', async () => {
  const ids = [];
  const sender = load('lib/intent-request.ts', {}, async (_, init) => {
    ids.push(init.headers['Idempotency-Key']);
    if (ids.length === 1) throw Error('offline');
    if (ids.length === 2) return new Response('{');
    const status = [0, 0, 0, 503, 409, 200, 503, 200][ids.length];
    return Response.json(status === 200 ? {answer:'OK', session_id:'fixture'} : {}, {status});
  }).createIntentSender();
  await assert.rejects(sender.post('one'));
  await assert.rejects(sender.post('one'));
  await sender.post('one');
  await sender.post('one');
  await sender.post('two');
  await sender.post('two');
  sender.reset();
  await sender.post('two');
  assert.equal(new Set(ids.slice(0, 4)).size, 1);
  assert.equal(new Set(ids).size, 4);
});

test('invalid attachments and incompatible modes never spend guest or account quota', async () => {
  for (const authenticated of [false, true]) {
    for (const requestId of [undefined, crypto.randomUUID()]) {
      let claims = 0;
      const record = () => {
        claims++;
        return Response.json([{allowed:true,remaining:1,reset_at:'2030-01-01T00:00:00Z',duplicate:false}]);
      };
      const {post, calls} = harness({tier:'paid', quotaReply:record, claim:record});
      for (const [body, status] of [
        [{image_url:'invalid'}, 400],
        [{image_url:'data:image/png;base64,AAAA', search:true}, 400],
        [{image_url:'data:image/png;base64,AAAA', search:'true'}, 400],
        [{workspace_agent:true, search:true}, authenticated ? 400 : 403],
      ]) {
        const result = await post({message:'Inspect this image', ...body}, {authenticated, requestId});
        assert.equal(result.status, status);
      }
      assert.equal(claims, 0);
      assert.equal(calls.length, 0);
    }
  }
});

test('rejected Workbench drafts and applets do not consume generation quota', async () => {
  let claims = 0;
  const {post, calls} = harness({tier:'paid', quotaReply:() => {
    claims++;
    return Response.json([{allowed:true, remaining:1, reset_at:'2030-01-01T00:00:00Z'}]);
  }});
  for (const [body, status] of [
    [[], 400],
    [{prompt:'  '}, 400],
    [{prompt:'x'.repeat(500001)}, 413],
    [{kind:'applet', prompt:'Build an applet'}, 403],
  ]) {
    const response = await post(body, {artifact:true, authenticated:true});
    assert.equal(response.status, status);
    assert.equal(response.headers.get('x-ratelimit-remaining'), null);
  }
  assert.equal(claims, 0);
  assert.equal(calls.length, 0);
});

test('missing Groq configuration leaves quota and the retry identifier unused', async () => {
  for (const authenticated of [false, true]) {
    const receipts = new Set();
    let legacyClaims = 0;
    const claim = ({p_request_id}) => {
      const duplicate = receipts.has(p_request_id);
      receipts.add(p_request_id);
      return Response.json([{duplicate, allowed:!duplicate, remaining:duplicate ? null : 1, reset_at:'2030-01-01T00:00:00Z'}]);
    };
    const unavailable = harness({key:' ', claim, quotaReply:() => {
      legacyClaims++;
      return Response.json([{allowed:true, remaining:1, reset_at:'2030-01-01T00:00:00Z'}]);
    }});
    const body = {message:'Tell me a story.'};
    const options = {authenticated, requestId:crypto.randomUUID()};
    for (const request of [{authenticated}, options]) {
      const result = await unavailable.post(body, request);
      assert.equal(result.status, 503);
      assert.equal(result.headers.get('x-ratelimit-remaining'), null);
    }
    assert.equal(unavailable.calls.length, 0);
    assert.equal(legacyClaims, 0);
    assert.equal(receipts.size, 0);
    const restored = harness({claim, replies:[{content:'Story'}]});
    const retry = await restored.post(body, options);
    assert.equal(retry.status, 200);
    assert.equal(restored.calls.length, 1);
    assert.equal((await restored.post(body, options)).status, 409);
    assert.equal(restored.calls.length, 1);
  }
});

test('session failures cannot move a signed-in retry onto guest quota', async () => {
  const claims = [];
  const ids = [];
  const calls = [];
  let authStatus = 200;
  const env = {NEXT_PUBLIC_SUPABASE_URL:'https://supabase.example', SUPABASE_SECRET_KEY:crypto.randomUUID(), GROQ_API:'fixture'};
  const route = load('app/api/intent/route.ts', env, async (url, init) => {
    const path = new URL(url).pathname;
    if (path === '/auth/v1/user') {
      if (authStatus === 0) throw Error('offline');
      if (authStatus === 204) return Response.json({});
      if (authStatus !== 200) return new Response(null, {status:authStatus});
      return Response.json({id:'fixture', email_confirmed_at:'2026-01-01'});
    }
    if (path.endsWith('/loosemouth_billing_entitlements')) return Response.json([]);
    if (path.endsWith('/consume_inference_quota_once')) {
      const claim = JSON.parse(init.body);
      const duplicate = claims.some(c => c.p_actor_key === claim.p_actor_key && c.p_request_id === claim.p_request_id);
      claims.push(claim);
      if (claims.length === 1) throw Error('lost response');
      return Response.json([{duplicate, allowed:false, remaining:duplicate ? null : 0, reset_at:'2030-01-01T00:00:00Z'}]);
    }
    calls.push(path);
    throw Error('Unexpected downstream call');
  });
  const sender = load('lib/intent-request.ts', {}, async (_, init) => {
    ids.push(init.headers['Idempotency-Key']);
    return route.POST(new NextRequest(endpoint, init));
  }).createIntentSender();
  const send = token => sender.post(JSON.stringify({message:'Hello'}), token);
  assert.equal((await send('initial')).response.status, 503);
  for (const [status, expected] of [[401,401],[403,401],[503,503],[0,503],[204,503]]) {
    authStatus = status;
    const {response} = await send('expired');
    assert.equal(response.status, expected);
    assert.equal(response.headers.get('x-ratelimit-remaining'), null);
    assert.equal(claims.length, 1);
  }
  authStatus = 200;
  assert.equal((await send('refreshed')).response.status, 409);
  assert.equal(new Set(ids).size, 1);
  assert.equal(claims.length, 2);
  assert.deepEqual(calls, []);
});

for (const allowed of [true, false]) {
  test(`malformed reset times invalidate quota decisions with allowed=${allowed}`, async () => {
    for (const reset_at of ['0', '2030-01-01', '2030-01-01T00:00:00', '2030-02-29T12:00:00Z',
      '2030-01-01T24:00:00Z', '2030-01-01T00:00:00+24:00', '2030-01-01T00:00:00Z\n']) {
      const decision = {allowed, remaining:0, reset_at};
      for (const requestId of [undefined, crypto.randomUUID()]) {
        const {post, calls} = harness({quotaReply:() => Response.json([decision]), claim:() => Response.json([{...decision, duplicate:false}]), replies:[{content:'Hello'}]});
        const result = await post({message:'Hello'}, {requestId});
        assert.equal(result.status, 503, reset_at);
        assert.equal(result.headers.get('x-ratelimit-reset'), null);
        assert.equal(calls.length, 0);
      }
    }
  });
}

test('quota reset preserves PostgreSQL precision and local calendar date across UTC midnight', async () => {
  for (const reset_at of ['2028-02-29T23:59:59.123456-05:00', '2030-01-01T00:00:00+05:30']) {
    const {post} = harness({claim:() => Response.json([{allowed:false, remaining:0, reset_at, duplicate:false}])});
    const result = await post({message:'Hello'}, {requestId:crypto.randomUUID()});
    assert.equal(result.status, 429);
    assert.equal(result.headers.get('x-ratelimit-reset'), reset_at);
  }
});

test('INTENT reports a counted retry only for a complete quota receipt', async () => {
  const receipt = {duplicate:true, allowed:false, remaining:null, reset_at:'2030-01-01T00:00:00.123456+00:00'};
  for (const fields of [{reset_at:undefined}, {reset_at:null}, {reset_at:'0'}, {remaining:undefined}, {remaining:0}, {remaining:1}]) {
    const {post, calls} = harness({claim:() => Response.json([{...receipt, ...fields}])});
    const response = await post({message:'Hello'}, {requestId:crypto.randomUUID()});
    assert.equal(response.status, 503);
    assert.match((await response.json()).error, /may have counted/i);
    assert.equal(calls.length, 0);
  }
  const {post, calls} = harness({claim:() => Response.json([receipt])});
  assert.equal((await post({message:'Hello'}, {requestId:crypto.randomUUID()})).status, 409);
  assert.equal(calls.length, 0);
});

test('a duplicate marker cannot authorize a legacy inference request', async () => {
  const {post, calls} = harness({
    quotaReply:() => Response.json([{duplicate:true, allowed:true, remaining:1, reset_at:'2030-01-01T00:00:00Z'}]),
    replies:[{content:'Hello'}],
  });
  assert.equal((await post({message:'Hello'})).status, 503);
  assert.equal(calls.length, 0);
});

test('provider rejection after a quota claim cannot spend another turn on an identical retry', async () => {
  for (const status of [400, 401, 403, 409, 429, 503]) {
    const receipts = new Set();
    const {post, calls} = harness({
      replies:[new Response('private provider detail', {status}), {content:'Unexpected replay'}],
      claim:({p_request_id}) => {
        const duplicate = receipts.has(p_request_id);
        receipts.add(p_request_id);
        return Response.json([{duplicate, allowed:!duplicate, remaining:duplicate ? null : 1, reset_at:'2030-01-01T00:00:00Z'}]);
      },
    });
    const sender = load('lib/intent-request.ts', {}, (_, init) =>
      post(JSON.parse(init.body), {requestId:init.headers['Idempotency-Key']})
    ).createIntentSender();
    const body = JSON.stringify({message:'Hello'});
    const first = await sender.post(body);
    const retry = await sender.post(body);
    assert.equal(receipts.size, 1, 'quota claims for provider status ' + status);
    assert.equal(calls.length, 1);
    assert.equal(first.response.status, status === 429 ? 503 : 502);
    assert.equal(first.response.headers.get('x-ratelimit-remaining'), '1');
    assert.equal(first.response.headers.get('x-ratelimit-limit'), '5');
    assert.equal(first.response.headers.get('x-ratelimit-reset'), '2030-01-01T00:00:00Z');
    assert.equal(retry.response.headers.get('x-ratelimit-remaining'), null);
    assert.doesNotMatch(JSON.stringify(first.data), /private provider detail/);
    assert.equal(retry.response.status, 409);
    assert.match(first.data.error, /This request counted toward your limit/);
    assert.match(first.data.error, /edit.*another turn/i);
    if (status === 429) assert.match(first.data.error, /Groq.*temporarily/i);
  }
});

test('an intervening rejection cannot discard a possibly committed INTENT claim', async () => {
  for (const status of [403, 408, 429]) {
    const receipts = new Set();
    const {post, calls} = harness({
      replies:[{content:'First answer'}, {content:'Unexpected replay'}],
      claim:({p_request_id}) => {
        const duplicate = receipts.has(p_request_id);
        receipts.add(p_request_id);
        return Response.json([{duplicate, allowed:!duplicate, remaining:duplicate ? null : 1, reset_at:'2030-01-01T00:00:00Z'}]);
      },
    });
    let attempts = 0;
    const sender = load('lib/intent-request.ts', {}, async (_, init) => {
      attempts++;
      if (attempts === 2) return Response.json({error:'Rejected before routing'}, {status});
      const response = await post(JSON.parse(init.body), {requestId:init.headers['Idempotency-Key']});
      if (attempts === 1) {
        assert.equal(response.status, 200);
        throw new Error('Lost response');
      }
      return response;
    }).createIntentSender();
    const body = JSON.stringify({message:'Hello'});
    await assert.rejects(sender.post(body), /Lost response/);
    assert.equal((await sender.post(body)).response.status, status);
    assert.equal((await sender.post(body)).response.status, 409);
    assert.equal(receipts.size, 1);
    assert.equal(calls.length, 1);
    assert.equal(attempts, 3);
  }
});

test('a successful retry releases the key for the next intentional submission', async () => {
  const ids = [];
  const sender = load('lib/intent-request.ts', {}, async (_, init) => {
    ids.push(init.headers['Idempotency-Key']);
    const status = [503, 429, 200, 200][ids.length - 1];
    return Response.json(status === 200 ? {answer:'OK', session_id:'fixture'} : {}, {status});
  }).createIntentSender();
  for (let i = 0; i < 4; i++) await sender.post('same');
  assert.equal(new Set(ids.slice(0, 3)).size, 1);
  assert.notEqual(ids[2], ids[3]);
});

test('quota claims stop at the configured RPC on redirects', async t => {
  const {createServer} = require('node:http');
  const paths = [];
  const server = createServer((request, response) => {
    paths.push(request.url);
    request.resume();
    if (request.url === '/unexpected') {
      response.writeHead(503).end();
      return;
    }
    response.writeHead(307, {Location:'/unexpected'}).end();
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const {consumeQuota} = load('lib/inference-quota.ts', {
    NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:' + server.address().port,
    SUPABASE_SERVICE_ROLE_KEY: 'local-fixture',
  }, fetch);
  assert.equal(await consumeQuota('test-user', 8, 3600), null);
  assert.equal(await consumeQuota('test-user', 8, 3600, crypto.randomUUID()), null);
  assert.deepEqual(paths, ['/rest/v1/rpc/consume_inference_quota', '/rest/v1/rpc/consume_inference_quota_once']);
});

test('workspace provider failure reports the confirmed allowance without retrying the claim', async () => {
  let claims = 0;
  const {post} = harness({
    tier:'paid',
    replies:[new Response('Unavailable', {status:503})],
    quotaReply:() => {
      claims++;
      return Response.json([{allowed:true, remaining:72, reset_at:'2030-01-01T00:00:00Z'}]);
    },
  });
  const result = await post({message:'Draft a report', workspace_agent:true}, {authenticated:true});
  assert.equal(result.status, 502);
  assert.equal(claims, 1);
  const {error} = await result.json();
  assert.match(error, /workspace is unchanged/i);
  assert.match(error, /This request counted toward your limit/);
  assert.match(error, /resending.*another turn/i);
  assert.equal(result.headers.get('x-ratelimit-remaining'), '72');
  assert.equal(result.headers.get('x-ratelimit-limit'), '100');
  assert.equal(result.headers.get('x-ratelimit-reset'), '2030-01-01T00:00:00Z');
});

test('incomplete JSON successes cannot settle a pending INTENT claim', async () => {
  const ids = [];
  const valid = { answer: 'Confirmed', session_id: 'fixture',
    sources: [{ title: 'Fixture', url: 'https://example.test/', snippet: '', date: '' }] };
  const replies = [null, {}, { ...valid, answer: 42 }, { ...valid, answer: '  ' },
    { ...valid, session_id: null }, { ...valid, session_id: '' },
    { ...valid, sources: { length: 1 } }, { ...valid, sources: [null] },
    { ...valid, sources: [{ ...valid.sources[0], title: {} }] }];
  const sender = load('lib/intent-request.ts', {}, async (_, init) => {
    ids.push(init.headers['Idempotency-Key']);
    return Response.json(replies.length ? replies.shift() : valid);
  }).createIntentSender();
  while (replies.length) await assert.rejects(sender.post('same'), /incomplete response/i);
  assert.equal((await sender.post('same')).data.answer, valid.answer);
  assert.equal(new Set(ids).size, 1);
  await sender.post('same');
  assert.notEqual(ids.at(-1), ids[0]);
});

test('web search failure on the last turn reports zero without suggesting another submission', async () => {
  const {post, calls} = harness({
    replies: [new Response('private detail', {status:503})],
    claim: () => Response.json([{allowed:true, duplicate:false, remaining:0, reset_at:'2030-01-01T00:00:00Z'}]),
  });
  const result = await post({message:'Find a source.', search:true}, {requestId:crypto.randomUUID()});
  assert.equal(result.status, 502);
  assert.equal(result.headers.get('x-ratelimit-remaining'), '0');
  assert.equal(calls.length, 1);
  const {error} = await result.json();
  assert.match(error, /web search.*last available turn/i);
  assert.doesNotMatch(error, /try again|edit|resend|private detail/i);
});

test('failed Workbench generations retain the confirmed balance without exposing provider errors', async t => {
  const log = t.mock.method(console, 'warn', () => {});
  for (const [kind, tier, remaining, reply, category] of [
    ['report', 'paid', 3, new Response('private provider response', {status:503}), 'provider_http'],
    ['applet', 'enhanced', 0, new Response('private provider response', {status:200}), 'invalid_response'],
    ['report', 'paid', 1, {content:'unchecked draft'}, 'incomplete_draft'],
    ['report', 'paid', 2, new DOMException('private detail', 'TimeoutError'), 'timeout'],
  ]) {
    let claims = 0;
    const reset = '2030-01-01T00:00:00Z';
    const {post, calls} = harness({tier, replies:[reply], quotaReply:() => {
      claims++;
      return Response.json([{allowed:true, remaining, reset_at:reset}]);
    }});
    const result = await post({kind, prompt:'Draft a brief'}, {authenticated:true, artifact:true});
    assert.equal(result.status, 502);
    assert.equal(claims, 1);
    assert.equal(calls.length, 1);
    assert.equal(result.headers.get('x-ratelimit-limit'), '8');
    assert.equal(result.headers.get('x-ratelimit-remaining'), String(remaining));
    assert.equal(result.headers.get('x-ratelimit-reset'), reset);
    assert.equal(result.headers.get('cache-control'), 'no-store');
    const {error} = await result.json();
    assert.doesNotMatch(error, /private|JSON|unchecked draft/i);
    assert.match(error, /counted.*Workbench/i);
    assert.match(error, /draft is unchanged/i);
    const [event, details] = log.mock.calls.at(-1).arguments;
    assert.equal(event, 'workbench_generation_failed');
    assert.deepEqual({...details}, category === 'provider_http' ? {category, status:503} : {category});
    if (category === 'incomplete_draft') assert.match(error, /narrower brief/i);
    if (remaining) assert.match(error, new RegExp(remaining + ' of 8 remaining'));
    else {
      assert.match(error, /hourly limit.*reset/i);
      assert.doesNotMatch(error, /try again|resubmit/i);
    }
  }
});

test('Workbench denial reports zero without implying the rejected request counted', async () => {
  const {post, calls} = harness({tier:'paid', quotaAllowed:false});
  const result = await post({kind:'report', prompt:'Draft a brief'}, {authenticated:true, artifact:true});
  assert.equal(result.status, 429);
  assert.equal(result.headers.get('x-ratelimit-remaining'), '0');
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.doesNotMatch((await result.json()).error, /counted/i);
  assert.equal(calls.length, 0);
});

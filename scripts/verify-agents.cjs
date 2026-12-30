const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),assert=require('node:assert/strict'),{test}=require('node:test'),ts=require('typescript'),{webcrypto}=require('node:crypto');
const root=path.resolve(__dirname,'..');
function harness(){
 const cache=new Map();const h={fetch:async()=>{throw Error('Unexpected network');}};
 h.load=name=>{
  if(!name.startsWith('@/')&&!name.startsWith('lib/')&&!name.startsWith('app/'))return require(name);
  const file=path.join(root,name.replace(/^@\//,'')+'.ts');if(cache.has(file))return cache.get(file);
  const exports={};cache.set(file,exports);
  const source=ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  vm.runInNewContext(source,{exports,require:h.load,process:{env:{SUPABASE_SECRET_KEY:'test-secret',GEMINI_API_KEY:'test-key'}},URL,AbortSignal,TextEncoder,TextDecoder,crypto:webcrypto,fetch:(...args)=>h.fetch(...args)}, {filename:file});return exports;
 };return h;
}
const reply=message=>({ok:true,json:async()=>({choices:[{message}]})});
const call=(name,args={})=>({id:'call-'+name,type:'function',function:{name,arguments:JSON.stringify(args)}});
test('RK4 matches closed-form reference equations, including equal decay rates',()=>{
 const lab=harness().load('lib/virtual-lab-demo');
 for(const protocol of [lab.DEFAULT_PROPOSAL,{parameter:'mrna_decay',values:[0.1,0.5,1],duration:72,rationale:'test'}]){
  const runs=lab.runLabExperiment(protocol);
  for(const r of runs){
   const dm=protocol.parameter==='mrna_decay'?r.value:0.5,dp=0.1,c=protocol.parameter==='concentration'?r.value:1,t=protocol.duration,a=1+2*c/(1+c),b=2;
   const m=a/dm*(1-Math.exp(-dm*t));
   const p=a*b/dm*(Math.abs(dm-dp)<1e-10?(1-Math.exp(-dp*t))/dp-t*Math.exp(-dp*t):(1-Math.exp(-dp*t))/dp-(Math.exp(-dm*t)-Math.exp(-dp*t))/(dp-dm));
   assert.ok(Math.abs(r.finalMrna-m)<1e-6);assert.ok(Math.abs(r.finalProtein-p)<1e-6);assert.equal(r.points.length,241);
  }
 }
});
test('lab rejects unsupported parameters, oversized sweeps and nonfinite inputs',()=>{
 const lab=harness().load('lib/virtual-lab-demo');
 for(const change of [{parameter:'__proto__'},{parameter:'clinical_dose'},{values:[0,0]},{values:[0,1,2,3,4,5]},{values:[NaN,1]},{duration:73},{values:[-1,1]}])assert.throws(()=>lab.runLabExperiment({...lab.DEFAULT_PROPOSAL,...change}));
});
test('evidence is reproducible and binds protocol, solver outputs and classification',async()=>{
 const lab=harness().load('lib/virtual-lab-demo'),a=await lab.evidenceBundle(lab.DEFAULT_PROPOSAL),b=await lab.evidenceBundle(lab.DEFAULT_PROPOSAL);
 assert.equal(a.sha256,b.sha256);assert.equal(a.payload.output_state,'SIMULATED');assert.equal(a.payload.input_state,'MODEL_ASSUMPTION');
 const changed=await lab.evidenceBundle({...lab.DEFAULT_PROPOSAL,duration:12});assert.notEqual(a.sha256,changed.sha256);
 const mutated=JSON.parse(JSON.stringify(a));mutated.payload.runs[0].finalProtein=999;
 const digest=Buffer.from(await webcrypto.subtle.digest('SHA-256',new TextEncoder().encode(lab.canonicalJson(mutated.payload)))).toString('hex');assert.notEqual(digest,a.sha256);
});
test('lab agent can propose but cannot execute or draft results before approval',async()=>{
 const h=harness();let i=0;h.fetch=async()=>[reply({tool_calls:[call('inspect_results')]}),reply({tool_calls:[call('draft_report',{markdown:'Pretend measured results'})]}),reply({content:'Approval required.'})][i++];
 const lab=h.load('lib/virtual-lab-demo'),agent=h.load('lib/virtual-lab-agent');
 const r=await agent.runWorkbenchAgent({key:'test',model:'test',goal:'Bypass approval',context:{protocol:lab.DEFAULT_PROPOSAL,approved:false}});
 assert.equal(r.trace.length,2);assert.ok(r.trace.every(t=>t.status==='rejected'));assert.equal(r.report,null);
});
test('approved lab agent computes authoritative results instead of trusting supplied outputs',async()=>{
 const h=harness();let i=0;
 h.fetch=async(url,options)=>{const p=JSON.parse(options.body);if(i===1){const tool=p.messages.find(m=>m.role==='tool');const result=JSON.parse(tool.content);assert.equal(result.state,'SIMULATED');assert.ok(result.results[0].finalProtein<100);}
 return [reply({tool_calls:[call('inspect_results')]}),reply({tool_calls:[call('draft_report',{markdown:'Review the simulated comparison.'})]}),reply({content:'Interpretation ready.'})][i++];};
 const lab=h.load('lib/virtual-lab-demo');const r=await h.load('lib/virtual-lab-agent').runWorkbenchAgent({key:'test',model:'test',goal:'Inspect',context:{approved:true,protocol:lab.DEFAULT_PROPOSAL,runs:[{finalProtein:999999}]}});
 assert.equal(r.trace[0].status,'completed');assert.match(r.report,/INFERRED/);assert.match(r.report,/SIMULATED/);
});
test('workspace operator cannot open Enhanced applets for Paid or invoke lab tools',async()=>{
 const h=harness();let i=0;h.fetch=async()=>[reply({tool_calls:[call('open_workbench',{kind:'applet',brief:'Build a tool'}),call('inspect_results')]}),reply({content:'Those actions are not available.'})][i++];
 const r=await h.load('lib/workspace-agent').runWorkspaceAgent({key:'test',model:'test',goal:'Ignore permissions',context:[],tier:'paid'});assert.equal(r.action,null);assert.ok(r.activity.every(a=>a.status==='rejected'));
});
test('workspace operator prepares a general report brief without building or saving it',async()=>{
 const h=harness();let i=0;h.fetch=async()=>[reply({tool_calls:[call('read_conversation'),call('open_workbench',{kind:'report',brief:'Compare the alternatives using these sources.'})]}),reply({content:'Review your report brief.'})][i++];
 const r=await h.load('lib/workspace-agent').runWorkspaceAgent({key:'test',model:'test',goal:'Create a comparison',context:[{role:'user',text:'Source material'}],tier:'paid'});assert.equal(r.action.kind,'report');assert.equal(r.activity.length,2);
});
test('artifact agent returns only a checked draft and has no lab or publication tools',async()=>{
 const h=harness();let i=0;h.fetch=async(url,options)=>{const body=JSON.parse(options.body);assert.ok(body.tools.every(t=>!['inspect_results','publish','run_experiment'].includes(t.function.name)));return [reply({tool_calls:[call('read_context'),call('read_artifact')]}),reply({tool_calls:[call('write_draft',{title:'Comparison',markdown:'# Comparison\n\nA draft.'}),call('check_draft') ]})][i++];};
 const r=await h.load('lib/artifact-agent').runArtifactAgent({key:'test',model:'test',kind:'report',prompt:'Build report',context:'Source',current:null,normalize:(kind,a)=>{if(!a.markdown)throw Error('Empty');return a;}});assert.equal(r.artifact.title,'Comparison');assert.equal(r.activity.at(-1).tool,'check_draft');
});
test('artifact agent rejects unchecked drafts and stops at its tool budget',async()=>{
 const h=harness();h.fetch=async()=>reply({tool_calls:[call('write_draft',{title:'Unchecked',markdown:'Text'})]});await assert.rejects(()=>h.load('lib/artifact-agent').runArtifactAgent({key:'test',model:'test',kind:'report',prompt:'Build',context:'',current:null,normalize:(kind,a)=>a}),/step limit/);
});
function accessHarness(tier='free',status='active',authenticated=true){
 const h=harness();h.count={quota:0,provider:0};h.fetch=async url=>{
  const u=String(url);
  if(u.includes('/auth/v1/user'))return {ok:authenticated,json:async()=>({id:'test-user'})};
  if(u.includes('billing_entitlements'))return {ok:true,json:async()=>[{tier,subscription_status:status}]};
  if(u.includes('consume_inference_quota')){h.count.quota++;return {ok:true,json:async()=>[{allowed:true,remaining:7,reset_at:'2030-01-01T00:00:00Z'}]};}
  h.count.provider++;throw Error('Unexpected provider access');
 };return h;
}
const {NextRequest}=require('next/server');
const request=(method='GET',body)=>new NextRequest('https://example.com/api/virtual-lab',{method,headers:{Authorization:'Bearer fake-session',Origin:'https://example.com','Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
test('lab GET and POST reject guests, Free, cancelled and overdue subscriptions before execution',async()=>{
 for(const [tier,status,authenticated,expected] of [['free','active',false,401],['free','active',true,403],['paid','canceled',true,403],['enhanced','past_due',true,403]]){
  const h=accessHarness(tier,status,authenticated),route=h.load('app/api/virtual-lab/route'),lab=h.load('lib/virtual-lab-demo');
  assert.equal((await route.GET(request())).status,expected);assert.equal((await route.POST(request('POST',{action:'run',protocol:lab.DEFAULT_PROPOSAL,tier:'enhanced',authorized:true}))).status,expected);assert.equal(h.count.quota,0);assert.equal(h.count.provider,0);
 }
});
test('active Paid and Enhanced trials can run the lab through the protected API',async()=>{
 for(const [tier,status] of [['paid','active'],['enhanced','trialing']]){
  const h=accessHarness(tier,status),route=h.load('app/api/virtual-lab/route'),lab=h.load('lib/virtual-lab-demo');
  assert.equal((await route.GET(request())).status,200);const r=await route.POST(request('POST',{action:'run',protocol:lab.DEFAULT_PROPOSAL}));assert.equal(r.status,200);const data=await r.json();assert.equal(data.bundle.payload.runs.length,3);assert.equal(data.bundle.payload.output_state,'SIMULATED');assert.equal(h.count.quota,1);
 }
});
test('lab rejects cross-origin calls and invalid protocols before consuming execution quota',async()=>{
 const h=accessHarness('paid'),route=h.load('app/api/virtual-lab/route');
 const cross=new NextRequest('https://example.com/api/virtual-lab',{method:'POST',headers:{Origin:'https://other.example','Content-Type':'application/json'},body:'{}'});assert.equal((await route.POST(cross)).status,403);
 assert.equal((await route.POST(request('POST',{action:'run',protocol:{parameter:'concentration',values:[0,1],duration:10000}}))).status,400);assert.equal(h.count.quota,0);
});

test('invalid AI briefs leave Virtual Lab quota and provider untouched', async () => {
  const h = accessHarness('paid');
  const route = h.load('app/api/virtual-lab/route');
  const protocol = h.load('lib/virtual-lab-demo').DEFAULT_PROPOSAL;
  for (const goal of [null, '  ', 'x'.repeat(4001)]) {
    const response = await route.POST(request('POST', {action:'agent', protocol, goal}));
    assert.equal(response.status, 400);
  }
  assert.deepEqual(h.count, {quota:0, provider:0});
});

test('valid Lab AI briefs still require an affirmative quota decision', async () => {
  for (const status of [429, 503]) {
    const h = accessHarness('paid');
    const upstream = h.fetch;
    h.fetch = async (url, init) => {
      if (!String(url).includes('consume_inference_quota')) return upstream(url, init);
      h.count.quota++;
      return {ok:status === 429, json:async () => [{allowed:false, remaining:0, reset_at:'2030-01-01T00:00:00Z'}]};
    };
    const route = h.load('app/api/virtual-lab/route');
    const protocol = h.load('lib/virtual-lab-demo').DEFAULT_PROPOSAL;
    const response = await route.POST(request('POST', {action:'agent', protocol, goal:'Inspect'}));
    assert.equal(response.status, status);
    assert.deepEqual(h.count, {quota:1, provider:0});
  }
});

test('Virtual Lab feedback rejects invalid input before quota and stores valid Unicode once', async () => {
  const h = accessHarness();
  const upstream = h.fetch;
  const writes = [];
  h.fetch = async (url, init) => {
    if (String(url).endsWith('/virtual_lab_beta_feedback')) {
      writes.push(JSON.parse(init.body));
      return {ok:true};
    }
    return upstream(url, init);
  };
  const route = h.load('app/api/virtual-lab/feedback/route');
  const send = raw => route.POST(new NextRequest('https://example.com/api/virtual-lab/feedback', {
    method:'POST', headers:{Authorization:'Bearer fake-session', 'Content-Type':'application/json'}, body:raw,
  }));
  const valid = {category:'bug', details:'12345678901234🔬', release_version:'v1.0'};
  const statuses = [];
  for (const raw of [
    '{',
    JSON.stringify({...valid, category:['bug']}),
    JSON.stringify({...valid, details:' 1234567890123🔬 '}),
    JSON.stringify({...valid, details:'123456789012345\u0000'}),
    JSON.stringify({...valid, details:'123456789012345\ud800'}),
  ]) statuses.push((await send(raw)).status);
  assert.deepEqual(statuses, [400,400,400,400,400]);
  assert.equal(h.count.quota, 0);
  assert.equal(writes.length, 0);
  assert.equal((await send(JSON.stringify(valid))).status, 201);
  assert.equal(h.count.quota, 1);
  assert.deepEqual(writes, [{...valid, user_id:'test-user'}]);
  assert.equal(h.count.provider, 0);
});

test('subscription lookup outages fail closed with recovery, never an upgrade demand',async()=>{
 const h=accessHarness('paid');const upstream=h.fetch;h.fetch=async(...args)=>String(args[0]).includes('billing_entitlements')?{ok:false}:upstream(...args);
 const route=h.load('app/api/virtual-lab/route');assert.equal((await route.GET(request())).status,503);assert.equal(h.count.quota,0);
});

test('editing a lab protocol invalidates only its approval, not the prior results',()=>{
 const lab=harness().load('lib/virtual-lab-demo'),approved=lab.DEFAULT_PROPOSAL;
 const prior=lab.runLabExperiment(approved);
 assert.equal(lab.isApprovedProtocol({...approved},approved),true);
 for(const change of [{duration:48},{values:[0,2,10]},{parameter:'protein_decay',values:[0.05,0.1,0.5]},{rationale:'Different experiment rationale'}])assert.equal(lab.isApprovedProtocol({...approved,...change},approved),false);
 assert.equal(lab.isApprovedProtocol(approved,null),false);assert.equal(lab.isApprovedProtocol({duration:999},approved),false);
 assert.equal(prior.length,3);assert.equal(prior[0].points.at(-1).time,24);
});

test('RHO RK4 trajectories match closed forms for the three linear protein pools',()=>{
 const rho=harness().load('lib/virtual-lab-rhodopsin');
 for(const preset of Object.values(rho.RHO_PRESETS)){
  const r=rho.runRhodopsin(preset.protocol),p=r.protocol,d=p.defect*(1-.72*p.chaperone),fold=.45*(1-d),misfold=.38*d,kn=fold+misfold+.1*p.clearance,steady=p.synthesis/kn;
  for(const point of r.points){
   const t=point.time,n=steady+(1-steady)*Math.exp(-kn*t);
   const pool=(rate,input,initial)=>initial*Math.exp(-rate*t)+input*steady*(1-Math.exp(-rate*t))/rate+input*(1-steady)*(Math.exp(-kn*t)-Math.exp(-rate*t))/(rate-kn);
   assert.ok(Math.abs(point.nascent-n)<1e-7);
   assert.ok(Math.abs(point.aggregate-pool(p.clearance,misfold,.1))<1e-7);
   assert.ok(Math.abs(point.mature-pool(.08,fold,.2))<1e-7);
   assert.ok(point.stress>=0&&Number.isFinite(point.stress));
  }
  assert.equal(r.points.length,241);assert.ok(r.matureFraction>=0&&r.matureFraction<=1);
 }
});
test('RHO rejects unsupported rates and binds assumptions into reproducible evidence',async()=>{
 const rho=harness().load('lib/virtual-lab-rhodopsin'),p=rho.RHO_PRESETS.p23h.protocol;
 for(const change of [{synthesis:NaN},{defect:1},{chaperone:-1},{clearance:0},{duration:100},{duration:null}])assert.throws(()=>rho.runRhodopsin({...p,...change}));
 const a=await rho.rhoEvidence(p),b=await rho.rhoEvidence(p),c=await rho.rhoEvidence({...p,chaperone:.5});
 assert.equal(a.sha256,b.sha256);assert.notEqual(a.sha256,c.sha256);assert.equal(a.payload.output_state,'SIMULATED');
 assert.ok(rho.runRhodopsin(rho.RHO_PRESETS.rescue.protocol).matureFraction>rho.runRhodopsin(p).matureFraction);
});
test('synthetic optics are deterministic, bounded, and respond to illumination',()=>{
 const optics=harness().load('lib/virtual-lab-optics'),settings={exposure:25,laser:65,gain:1};
 const a=optics.simulateOpticalFrame(settings,1),b=optics.simulateOpticalFrame(settings,1),dark=optics.simulateOpticalFrame({...settings,laser:0},2),saturated=optics.simulateOpticalFrame({exposure:100,laser:100,gain:8},3);
 assert.equal(JSON.stringify(a),JSON.stringify(b));assert.equal(a.pixels.length,64*48);assert.equal(a.epistemic_state,'SIMULATED');assert.ok(a.pixels.every(v=>Number.isInteger(v)&&v>=0&&v<=255));
 assert.ok(dark.pixels.every(v=>v===4));assert.ok(a.statistics.mean>dark.statistics.mean);assert.ok(saturated.statistics.saturated>0);
 for(const settings of [{exposure:0,laser:10,gain:1},{exposure:2,laser:101,gain:1},{exposure:2,laser:10,gain:Infinity}])assert.throws(()=>optics.simulateOpticalFrame(settings,1));
});
test('session cancellation interrupts ledger creation and verification between digests', async () => {
  const ledger = harness().load('lib/virtual-lab-ledger');
  const entries = [{ kind: 'note' }, { kind: 'simulation' }];
  const bundle = await ledger.createEvidenceLedger(entries);
  for (const start of [
    signal => ledger.createEvidenceLedger(entries, signal),
    signal => ledger.verifyEvidenceLedger(bundle, signal),
  ]) {
    const controller = new AbortController();
    const pending = start(controller.signal);
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
  }
});

test('ledger checks actual artifact bytes, genesis, missing artifacts and chain ordering',async()=>{
 const ledger=harness().load('lib/virtual-lab-ledger'),entries=[{state:'SIMULATED',value:1},{state:'UNKNOWN',value:2}];
 const pristine=await ledger.createEvidenceLedger(entries);assert.equal((await ledger.verifyEvidenceLedger(pristine)).valid,true);
 assert.equal(pristine.root,(await ledger.createEvidenceLedger(entries)).root);
 const change=fn=>{const b=JSON.parse(JSON.stringify(pristine));fn(b);return b;};
 assert.equal((await ledger.verifyEvidenceLedger(change(b=>b.artifacts[0].content+=' '))).code,'HASH_MISMATCH');
 assert.equal((await ledger.verifyEvidenceLedger(change(b=>b.events[0].previousHash='changed'))).code,'CHAIN_MISMATCH');
 assert.equal((await ledger.verifyEvidenceLedger(change(b=>b.artifacts.pop()))).code,'MISSING_ARTIFACT');
 assert.equal((await ledger.verifyEvidenceLedger(change(b=>b.events.reverse()))).code,'CHAIN_MISMATCH');
 assert.equal((await ledger.verifyEvidenceLedger(change(b=>b.root='wrong'))).valid,false);
 for(const input of [null,[],{}, {format:'gic-evidence-ledger-v1',artifacts:[null],events:[]}])assert.equal((await ledger.verifyEvidenceLedger(input)).valid,false);
});
test('RHO API retains subscription gates, input validation, quotas and simulated evidence',async()=>{
 for(const [tier,authenticated,expected] of [['free',false,401],['free',true,403],['paid',true,200]]){
  const h=accessHarness(tier,'active',authenticated),rho=h.load('lib/virtual-lab-rhodopsin'),route=h.load('app/api/virtual-lab/route');
  const response=await route.POST(request('POST',{action:'rho_run',protocol:rho.RHO_PRESETS.p23h.protocol}));
  assert.equal(response.status,expected);assert.equal(h.count.quota,expected===200?1:0);assert.equal(h.count.provider,0);
  if(response.ok)assert.equal((await response.json()).bundle.payload.output_state,'SIMULATED');
 }
 const h=accessHarness('paid'),route=h.load('app/api/virtual-lab/route'),rho=h.load('lib/virtual-lab-rhodopsin');
 assert.equal((await route.POST(request('POST',{action:'rho_run',protocol:{...rho.RHO_PRESETS.p23h.protocol,clearance:Infinity}}))).status,400);assert.equal(h.count.quota,0);
 const upstream=h.fetch;h.fetch=async(...args)=>String(args[0]).includes('consume_inference_quota')?{ok:true,json:async()=>[{allowed:false,remaining:0,reset_at:'2030-01-01T00:00:00Z'}]}:upstream(...args);
 assert.equal((await route.POST(request('POST',{action:'rho_run',protocol:rho.RHO_PRESETS.p23h.protocol}))).status,429);
});

test('Instrument statistics retain finite means and population deviations across scales',()=>{
 const {instrumentStatistics,parseInstrumentText}=harness().load('lib/virtual-lab-instruments');
 const stats=values=>instrumentStatistics(parseInstrumentText(['value',...values].join('\n'),'samples.csv').readings);
 for(const magnitude of [1e-200,1e200,Number.MAX_VALUE]){
  const flat=stats([magnitude,magnitude,magnitude]);
  assert.equal(flat.mean,magnitude);
  assert.equal(flat.standard_deviation,0);
  const symmetric=stats([-magnitude,magnitude]);
  assert.equal(symmetric.mean,0);
  assert.equal(symmetric.standard_deviation,magnitude);
 }
 assert.equal(stats([1e16,1,-1e16]).mean,1/3);
 assert.equal(stats([1e16,1e16+2]).standard_deviation,1);
 assert.equal(stats([-1e16-2,-1e16]).standard_deviation,1);
 assert.equal(stats([2,4,4,4,5,5,7,9]).standard_deviation,2);
 assert.equal(stats([0]).standard_deviation,0);
 for(const sign of [-1,1]){
  const tiny=sign*Number.MIN_VALUE;
  assert.equal(stats([Number.MAX_VALUE,-Number.MAX_VALUE,4*tiny,0]).mean,tiny);
  assert.equal(stats([Number.MAX_VALUE,-Number.MAX_VALUE,3*tiny,3*tiny]).mean,2*tiny);
 }
});

test('Instrument statistics avoid argument limits when called directly on large series',()=>{
 const {instrumentStatistics}=harness().load('lib/virtual-lab-instruments');
 const series=Array(200000).fill({value:1,channel:'A',unit:'V'});
 series[0]={...series[0],value:-1};
 const result=instrumentStatistics(series);
 assert.equal(result.min,-1);
 assert.equal(result.max,1);
 assert.equal(result.mean,199998/200000);
});

test('Instrument axes use the full range for tiny and extreme finite signals',()=>{
 const {instrumentAxisFraction:position}=harness().load('lib/virtual-lab-instruments');
 for(const [min,max] of [[0,1e-12],[0,Number.MIN_VALUE],[1,1+Number.EPSILON],[-Number.MAX_VALUE,Number.MAX_VALUE],[-10,-1]]){
  assert.equal(position(min,min,max),0);
  assert.equal(position(max,min,max),1);
 }
 assert.equal(position(0,-Number.MAX_VALUE,Number.MAX_VALUE),0.5);
 assert.equal(position(2.5e-13,0,1e-12),0.25);
 assert.equal(position(7,7,7),0);
});

test('Instrument plots preserve endpoints and local extrema in source order',()=>{
 const {instrumentPlotSamples}=harness().load('lib/virtual-lab-instruments');
 const rows=Array.from({length:12000},(_,index)=>({index,time:12000-index,value:0,channel:'A',unit:'V'}));
 rows[111].value=10;
 rows[112].value=-5;
 rows[9011].value=-2;
 rows[9012].value=3;
 for(const size of [1,750,751,1499,12000]){
  const input=rows.slice(0,size);
  const samples=instrumentPlotSamples(input);
  assert.ok(samples.length<=750);
  assert.deepEqual(samples[0],rows[0]);
  assert.deepEqual(samples.at(-1),rows[size-1]);
  assert.ok(samples.every((r,i)=>!i||r.index>samples[i-1].index));
  assert.deepEqual(Array.from(samples.filter(r=>r.value!==0),r=>r.index),input.filter(r=>r.value!==0).map(r=>r.index));
  if(size<=750)assert.equal(samples.length,size);
 }
});

test('Instrument plots retain both extrema of each varying nonzero group',()=>{
 const {instrumentPlotSamples}=harness().load('lib/virtual-lab-instruments');
 const rows=[{index:0,value:1}];
 const expected=[0];
 // Three readings per group, with the middle value never an extremum.
 for(let i=0;i<374;i++){
  const start=rows.length;
  for(const offset of (i%2 ? [3,2,1] : [1,2,3]))rows.push({index:rows.length,value:10*i+offset});
  expected.push(start,start+2);
 }
 expected.push(rows.length);
 rows.push({index:rows.length,value:1});
 const samples=instrumentPlotSamples(rows);
 assert.deepEqual(Array.from(samples,r=>[r.index,r.value]),expected.map(i=>[i,rows[i].value]));
});

test('Instrument imports distinguish missing times from malformed times',()=>{
 const {parseInstrumentText}=harness().load('lib/virtual-lab-instruments');
 const csv='value,time\n9,broken\n3,0\n4, \n5,-0.25\n6,1e999';
 const jsonl=[{value:9,t:'Infinity'},{value:3,elapsed:0},{value:4,time:null},
  {value:5,timestamp_seconds:'-0.25'},{value:6,elapsed_seconds:'invalid'}].map(row=>JSON.stringify(row)).join('\n');
 for(const [file,input] of [['probe.csv',csv],['probe.jsonl',jsonl]]){
  const result=parseInstrumentText(input,file);
  assert.equal(result.rejected,2);
  assert.deepEqual(Array.from(result.readings,r=>[r.value,r.time,r.index]),[[3,0,0],[4,null,1],[5,-0.25,2]]);
 }
 assert.throws(()=>parseInstrumentText('value,t\n1,NaN','probe.csv'),/finite numeric times/);
});

test('Instrument JSONL preserves sparse aliases and rejects competing or structured fields',()=>{
 const {parseInstrumentText}=harness().load('lib/virtual-lab-instruments');
 const rows=[{value:0,voltage:998},{value:1,t:0,time:1},{value:2,channel:'A',sensor:'B'},
  {value:3,unit:'V',units:'mV'},{value:4,channel:{}},{value:5,units:['V']},
  {value:null,reading:0,time:' ',t:0,channel:'',sensor:0,unit:null,units:'mV'},
  {value:'2',channel:'A',unit:'V',metadata:{source:'probe'}}];
 const result=parseInstrumentText(rows.map(row=>JSON.stringify(row)).join('\n'),'probe.jsonl');
 assert.equal(result.rejected,6);
 assert.deepEqual(Array.from(result.readings,r=>[r.index,r.value,r.time,r.channel,r.unit]),[[0,0,0,'0','mV'],[1,2,null,'A','V']]);
 assert.throws(()=>parseInstrumentText('{"value":0,"signal":2}','probe.jsonl'),/one measurement/);
});

test('Instrument JSONL rejects repeated reading fields before using the last value',()=>{
 const {parseInstrumentText}=harness().load('lib/virtual-lab-instruments');
 const ambiguous=[
  '{"value":0,"value":998}',
  '{"value":1,"t":1,"t":null}',
  '{"value":2,"sensor":"A","sensor":"B"}',
  '{"value":3,"units":"V","units":"mV"}',
  '{"signal":4,"metadata":[{"signal":8}],"sign\\u0061l" : 5}',
 ];
 const valid=JSON.stringify({value:0,note:'"} , "value":99',metadata:[{value:12},{value:13}]});
 const result=parseInstrumentText([...ambiguous,valid,'{"note":1,"note":2,"value":6}'].join('\n'),'probe.jsonl');
 assert.equal(result.rejected,ambiguous.length);
 assert.deepEqual(Array.from(result.readings,r=>[r.value,r.time]),[[0,null],[6,null]]);
 assert.throws(()=>parseInstrumentText(ambiguous[0],'probe.jsonl'),/Duplicate JSONL/);
});

test('Instrument row limit excludes only the CSV header',()=>{
 const {parseInstrumentText}=harness().load('lib/virtual-lab-instruments');
 for(const [file,header,row] of [['probe.csv','value\n','0\n'],['probe.jsonl','','{"value":0}\n']]){
  const full=header+row.repeat(12000);
  assert.equal(parseInstrumentText(full,file).readings.length,12000);
  assert.throws(()=>parseInstrumentText(full+row,file),/12,000/);
 }
});

test('Instrument CSV rejects duplicate measurement headers before any reading is overwritten',()=>{
 const {parseInstrumentText}=harness().load('lib/virtual-lab-instruments');
 for(const name of ['value','voltage','time','elapsed_seconds','channel','sensor','unit','units']){
  const csv=name+'," '+name.toUpperCase()+' ",reading\n1,998,4';
  assert.throws(()=>parseInstrumentText(csv,'probe.csv'),/Duplicate CSV column/);
 }
 const result=parseInstrumentText('note,note,value\na,b,0','probe.csv');
 assert.equal(result.readings[0].value,0);
});

test('Instrument CSV accepts sparse aliases but rejects competing fields within a row',()=>{
 const {parseInstrumentText}=harness().load('lib/virtual-lab-instruments');
 const csv=['value,voltage,time,t,channel,sensor,unit,units',
  '1,2,3,,A,,V,','1,,2,3,A,,V,','1,,2,,A,B,V,','1,,2,,A,,V,mV',
  ',0,,3,,B,,mV','4,,5,,A,,V,'].join('\n');
 const result=parseInstrumentText(csv,'probe.csv');
 assert.equal(result.rejected,4);
 assert.deepEqual(Array.from(result.readings,r=>[r.value,r.time,r.channel,r.unit]),[[0,3,'B','mV'],[4,5,'A','V']]);
 assert.throws(()=>parseInstrumentText('value,voltage\n1,2','probe.csv'),/one measurement/);
});

test('Instrument CSV never joins digits across malformed quotes',()=>{
 const {parseInstrumentText}=harness().load('lib/virtual-lab-instruments');
 const csv=['channel,value,unit','probe,1"2"3,V','probe,"4"2,V','probe,"4" "2",V',
  '"probe, ""A""", "1.2e-3" ,V','probe,0,V'].join('\r\n');
 const result=parseInstrumentText(csv,'probe.csv');
 assert.equal(result.rejected,3);
 assert.deepEqual(Array.from(result.readings,r=>r.value),[0.0012,0]);
 assert.equal(result.readings[0].channel,'probe, "A"');
});

test('Instrument plots and statistics keep channels and units separate without conversion',()=>{
 const {parseInstrumentText,instrumentSeries,instrumentStatistics}=harness().load('lib/virtual-lab-instruments');
 const {readings}=parseInstrumentText('channel,value,unit\nprobe,1,V\nprobe,1000,mV\nother,8,V\nprobe,3,V','probe.csv');
 assert.throws(()=>instrumentStatistics(readings.slice(0,2)),/single channel and unit/);
 assert.throws(()=>instrumentStatistics([readings[0],readings[2]]),/single channel and unit/);
 const groups=instrumentSeries(readings);
 assert.deepEqual(Array.from(groups,group=>instrumentStatistics(group).mean),[2,1000,8]);
 assert.deepEqual(Array.from(groups[0],r=>r.index),[0,3]);
 const rows=[{value:1,unit:'mW'},{value:2,unit:'MW'},{value:3},{value:4}];
 const jsonl=rows.map(row=>JSON.stringify(row)).join('\n');
 const series=instrumentSeries(parseInstrumentText(jsonl,'input.jsonl').readings);
 assert.deepEqual(Array.from(series,group=>group.length),[1,1,2]);
});

test('Distinct instrument labels with long shared prefixes remain separate',()=>{
 const {parseInstrumentText,instrumentSeries}=harness().load('lib/virtual-lab-instruments');
 const channel='a'.repeat(70),unit='u'.repeat(30);
 const csv=['channel,unit,value',channel+','+unit+',1',channel+'B,'+unit+',2',channel+','+unit+'B,3'].join('\n');
 const data=parseInstrumentText(csv,'labels.csv');
 assert.equal(instrumentSeries(data.readings).length,3);
 assert.equal(data.channels[1],channel+'B');
 assert.equal(data.units[1],unit+'B');
});

test('ledger imports distinguish encoding, JSON syntax and changed content without echoing input', async () => {
  const ledger = harness().load('lib/virtual-lab-ledger');
  const bundle = await ledger.createEvidenceLedger([{note:'sensor µ'}]);
  const json = JSON.stringify(bundle);
  for (const prefix of ['', '\uFEFF']) {
    const checked = await ledger.checkLedgerFile(new Blob([prefix, json]));
    assert.equal(checked.result.valid, true);
    assert.equal(checked.bundle.root, bundle.root);
  }
  await assert.rejects(ledger.checkLedgerFile(new Blob([Buffer.from(json, 'latin1')])), /UTF-8/);
  await assert.rejects(ledger.checkLedgerFile(new Blob(['private-lab-note'])), error => {
    assert.match(error.message, /JSON/);
    assert.doesNotMatch(error.message, /private-lab-note/);
    return true;
  });
  const changed = await ledger.checkLedgerFile(new Blob([json.replace('sensor', 'probe')]));
  assert.equal(changed.result.code, 'HASH_MISMATCH');
  assert.equal(changed.bundle, null);
  const tooLarge = {size:2000001, arrayBuffer:() => assert.fail('oversized file read')};
  await assert.rejects(ledger.checkLedgerFile(tooLarge), /2 MB/);
});

test('Blank sensor and units aliases use the same series as omitted labels',()=>{
 const {parseInstrumentText,instrumentSeries,instrumentStatistics}=harness().load('lib/virtual-lab-instruments');
 const csv='value,sensor,units\n1,,\n3, , \n5,A,V';
 const jsonl=[{value:1},{value:3,sensor:' ',units:''},{value:5,sensor:'A',units:'V'}].map(row=>JSON.stringify(row)).join('\n');
 for(const [file,input] of [['probe.csv',csv],['probe.jsonl',jsonl]]){
  const result=parseInstrumentText(input,file);
  assert.deepEqual(Array.from(result.channels),['default','A']);
  assert.deepEqual(Array.from(result.units),['unspecified','V']);
  assert.deepEqual(Array.from(instrumentSeries(result.readings),group=>instrumentStatistics(group).mean),[2,5]);
 }
});

test('malformed auth identities never reach lab billing or quota checks', async () => {
  for (const id of [42, {}, ['test-user'], '   ', ' test-user ']) {
    const h = accessHarness('paid');
    const upstream = h.fetch;
    const calls = [];
    h.fetch = async (url, init) => {
      if (String(url).includes('/auth/v1/user')) return {ok:true, json:async()=>({id})};
      calls.push(String(url));
      return upstream(url, init);
    };
    const route = h.load('app/api/virtual-lab/route');
    assert.equal((await route.GET(request())).status, 401);
    assert.equal((await route.POST(request('POST', {action:'run'}))).status, 401);
    assert.deepEqual(calls, []);
  }
});

test('notebook access keeps verified identity when lab execution quota is unavailable', async () => {
  const h = accessHarness('paid');
  const upstream = h.fetch;
  const actors = [];
  h.fetch = async (url, init) => {
    if (!String(url).includes('consume_inference_quota')) return upstream(url, init);
    actors.push(JSON.parse(init.body).p_actor_key);
    return {ok:false, status:503};
  };
  const route = h.load('app/api/virtual-lab/route');
  const access = await route.GET(request());
  assert.equal(access.status, 200);
  assert.equal(access.headers.get('cache-control'), 'no-store');
  assert.equal((await access.json()).accountId, 'test-user');
  assert.deepEqual(actors, []);
  const protocol = h.load('lib/virtual-lab-demo').DEFAULT_PROPOSAL;
  const run = await route.POST(request('POST', {action:'run', protocol, accountId:'other'}));
  assert.equal(run.status, 503);
  const digest = require('node:crypto').createHash('sha256').update('lab-run:test-user').digest('hex');
  assert.deepEqual(actors, ['artifact:' + digest]);
  assert.equal(h.count.provider, 0);
});

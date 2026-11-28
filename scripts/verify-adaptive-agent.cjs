const assert = require('node:assert/strict');
const {test} = require('node:test');
const load = require('./load-typescript.cjs');
const {planAgent, isBareArithmetic, runAdaptiveAgent} = load('lib/agents/orchestrator.ts');
const make = (extra={}) => planAgent({message:'Hello',mode:'fast',tier:'free',authenticated:false,search:false,deep:false,image:false,math:false,greeting:true,...extra});

test('router allocates small greeting budget and never enables web on greetings', () => {
  const p=make({search:true});
  assert.equal(p.agent,'fast'); assert.equal(p.search,false); assert.equal(p.outputTokens,256); assert.equal(p.maxCalls,1);
});
test('tier gates and complex reasoning remain bounded', () => {
  const p=make({mode:'enhanced',message:'Analyze the architecture',greeting:false});
  assert.equal(p.mode,'medium'); assert.equal(p.agent,'reasoning'); assert.equal(p.maxCalls,1);
});
test('local arithmetic only matches unambiguous numeric expressions', () => {
  for(const s of ['2+2','what is 16 * 9?','calculate 5%']) assert.equal(isBareArithmetic(s),true,s);
  for(const s of ['Compare 3+4 with 9','What happened in 2026?','Hello','2+2 and explain why','-2^2']) assert.equal(isBareArithmetic(s),false,s);
});
test('guest deep research never uses a second call', async () => {
  const p=make({message:'Research news',greeting:false,search:true,deep:true});
  let n=0; const result=await runAdaptiveAgent(p,async()=>{n++;return {answer:'No links',sources:[]}});
  assert.equal(n,1);assert.equal(result.evidence,'missing');
});
test('paid deep research retries missing evidence once, and stops on success', async () => {
  const p=make({message:'Research news',greeting:false,search:true,deep:true,authenticated:true,tier:'paid'});
  let n=0; const result=await runAdaptiveAgent(p,async({recovery,maxOutputTokens})=>{
    n++; if(!recovery)return {answer:'first',sources:[]};
    assert.ok(maxOutputTokens<=2048);return {answer:'second',sources:[{url:'https://example.org'}]};
  });
  assert.equal(n,2);assert.equal(result.answer,'second');assert.equal(result.evidence,'provider_links');
});
test('no retry for successful evidence, and failed recovery preserves first answer',async()=>{
  const p=make({greeting:false,search:true,deep:true,authenticated:true,tier:'enhanced'});
  const ok=await runAdaptiveAgent(p,async()=>({answer:'a',sources:[{url:'https://example.org'}]}));
  assert.equal(ok.calls,1);
  const fallback=await runAdaptiveAgent(p,async({recovery})=>{if(recovery)throw Error('offline');return {answer:'original',sources:[{url:'javascript:alert(1)'}]};});
  assert.equal(fallback.calls,2);assert.equal(fallback.answer,'original');assert.equal(fallback.evidence,'missing');
});

test('enhanced complex reasoning alone enables one optional critic', async () => {
  const p=make({message:'Analyze this architecture',mode:'enhanced',tier:'enhanced',authenticated:true,greeting:false});
  assert.equal(p.useCritic,true);assert.equal(p.maxCalls,2);
  const run=await runAdaptiveAgent(p,async()=>({answer:'draft',sources:[]}),async()=> 'revised');
  assert.equal(run.answer,'revised');assert.equal(run.calls,2);assert.equal(run.critic,'completed');
  const fallback=await runAdaptiveAgent(p,async()=>({answer:'draft',sources:[]}),async()=>{throw Error('offline')});
  assert.equal(fallback.answer,'draft');assert.equal(fallback.critic,'unavailable');
  assert.equal(make({message:'Analyze this architecture',mode:'enhanced',tier:'free',greeting:false}).useCritic,false);
});
const {boundedContext,contextForResearch,reviewedAnswer}=load('lib/agents/context.ts');
test('context keeps roles, limits characters, and ignores privileged roles',()=>{
  const rows=boundedContext([{role:'system',text:'bad'},{role:'user',text:'Earlier'},{role:'assistant',text:'A'.repeat(3000)},{role:'user',text:'Current'}],'Current',4000);
  assert.equal(rows.length,2);assert.equal(rows[0].role,'user');assert.ok(rows[1].content.length<=1600);
  assert.match(contextForResearch(rows,'new question'),/untrusted context/);
  assert.ok(boundedContext(Array.from({length:30},()=>({role:'user',text:'x'.repeat(2000)})),'other',4000).reduce((n,r)=>n+r.content.length,0)<=4000);
});
test('critic returns original for malformed or excessive revisions',()=>{
  assert.equal(reviewedAnswer('nonsense','draft'),'draft');
  assert.equal(reviewedAnswer('{"verdict":"keep"}','draft'),'draft');
  assert.equal(reviewedAnswer('{"verdict":"revise","corrected_answer":"fixed"}','draft'),'fixed');
  assert.equal(reviewedAnswer('{"verdict":"revise","corrected_answer":""}','draft'),'draft');
});

/** Synthetic paired baseline benchmark. No real user data; live execution opt-in. */
const { performance } = require('node:perf_hooks');
const load = require('./load-typescript.cjs');
const {planAgent,isBareArithmetic}=load('lib/agents/orchestrator.ts');
const {routeMathIntent}=load('lib/intent-math-router.ts');
const cases=[
  {id:'greeting',message:'Hello',greeting:true,check:a=>/\b(hello|hi|hey|help)\b/i.test(a)},
  {id:'arithmetic',message:'17 * 23',check:a=>/\b391\b/.test(a)},
  {id:'arithmetic-2',message:'(18 + 6) / 3',check:a=>/\b8\b/.test(a)},
  {id:'fact',message:'What is the capital of France?',check:a=>/\bParis\b/i.test(a)},
  {id:'logic',message:'All A are B. No B are C. Can any A be C? Answer yes or no and explain.',check:a=>/\bno\b/i.test(a)},
  {id:'reasoning',message:'Compare a queue and a stack. Name the ordering discipline of each.',check:a=>/\bFIFO\b/i.test(a)&&/\bLIFO\b/i.test(a)},
];
const live=process.argv.includes('--live');
const system='Answer the request accurately and concisely. Explain only as needed.';
const env=process.env;
const groqKey=env.GROQ_API||env.GROQ_API_KEY;
const geminiKey=env.GEMINI_API_KEY;
const groqModel=env.GIC_GROQ_FAST_MODEL||'openai/gpt-oss-20b';
const geminiModel=env.BENCH_GEMINI_MODEL||env.GIC_GEMINI_FAST_MODEL;
function plan(c){
  const math=routeMathIntent(c.message);
  const p=planAgent({message:c.message,mode:'fast',tier:'free',authenticated:false,search:false,deep:false,image:false,math:math.intent==='math',greeting:!!c.greeting});
  return {p,math,local:math.intent==='math'&&math.status==='solved'&&isBareArithmetic(c.message)};
}
async function remote(provider,c,budget,effort){
  const groq=provider!=='gemini';
  const key=groq?groqKey:geminiKey;
  const model=groq?groqModel:geminiModel;
  if(!key||!model)return {status:'skipped_missing_configuration'};
  const payload={model,messages:[{role:'system',content:system},{role:'user',content:c.message}],...(groq?{max_completion_tokens:budget,...(/^openai\/gpt-oss-(20b|120b)$/.test(model)?{reasoning_effort:effort}: {})}:{max_tokens:budget})};
  const t=performance.now();
  try{
    const response=await fetch(groq?'https://api.groq.com/openai/v1/chat/completions':'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',{method:'POST',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify(payload),signal:AbortSignal.timeout(45000)});
    const latency_ms=Math.round(performance.now()-t);
    if(!response.ok)return {status:'http_'+response.status,latency_ms};
    const data=await response.json();
    const answer=data.choices?.[0]?.message?.content;
    const usage=data.usage||{};
    return {status:typeof answer==='string'&&answer.trim()?'ok':'empty',latency_ms,pass:typeof answer==='string'&&c.check(answer),input_tokens:usage.prompt_tokens??null,output_tokens:usage.completion_tokens??null,total_tokens:usage.total_tokens??null,provider_calls:1};
  }catch{return {status:'network_or_timeout',latency_ms:Math.round(performance.now()-t)}}
}
(async()=>{
  if(!live){
    console.table(cases.map(c=>{const {p,local}=plan(c);return {id:c.id,agent:p.agent,baseline_calls:1,adaptive_calls:local?0:1,baseline_completion_ceiling:1200,adaptive_completion_ceiling:local?0:p.outputTokens};}));
    console.log('Dry run: call and completion ceilings only, not measured tokens or quality. Use --live for paid provider calls with configured keys and an explicit supported Gemini model.');
    return;
  }
  const results=[];
  for(const c of cases){
    const {p,math,local}=plan(c);
    const base=await remote('groq',c,1200,'low');
    const adaptive=local?{status:'ok',pass:c.check(math.resultText),latency_ms:0,input_tokens:0,output_tokens:0,total_tokens:0,provider_calls:0}:await remote('groq',c,p.outputTokens,p.effort);
    const gemini=await remote('gemini',c,1200,'low');
    results.push({id:c.id,groq_baseline:base,groq_adaptive:adaptive,gemini});
  }
  console.log(JSON.stringify({note:'Six synthetic tasks, heuristic checks, sequential calls; not production telemetry or general quality parity. No web/vision/critic coverage. No price assumptions.',results},null,2));
})().catch(()=>{console.error('Benchmark failed.');process.exitCode=1});

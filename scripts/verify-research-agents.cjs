const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const ts=require('typescript');
const vm=require('node:vm');
const source=fs.readFileSync(require('node:path').join(__dirname,'../lib/research-agent-registry.ts'),'utf8');
const registry={};
vm.runInNewContext(ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,{exports:registry});
test('only paid members can select research agents',()=>{
 for(const id of ['intent_r','bitvision','plm']){
  assert.equal(registry.getResearchAgent(id,'guest'),null);
  assert.equal(registry.getResearchAgent(id,'free'),null);
  assert.equal(registry.getResearchAgent(id,'paid').id,id);
  assert.equal(registry.getResearchAgent(id,'enhanced').id,id);
 }
});
test('reject unknown and prototype-inherited agent names',()=>{
 for(const id of ['__proto__','constructor','toString','unknown',null,{},[]])
  assert.equal(registry.getResearchAgent(id,'enhanced'),null);
});
test('research agents identify their external inference providers',()=>{
 for(const id of ['intent_r','bitvision','plm']){
  const a=registry.getResearchAgent(id,'paid');
  assert.match(a.instructions,/external/i);
  assert.equal(a.provider,'gemini');
 }
});

const loadClient = require('./load-typescript.cjs');
test('research requests use the authenticated agent endpoint and isolate other conversations', async () => {
  const calls = [];
  const { sendResearchMessage } = loadClient('lib/research-agent-client.ts', {}, (url, options) => calls.push({url, options}));
  const pair = researchAgent => ['user', 'assistant'].map(role => ({role, text: role, researchAgent}));
  assert.throws(() => sendResearchMessage('auto', '', [], 'test'), /Sign in/);
  for (const agent of ['auto', 'intent_r', 'plm', 'bitvision']) {
    for (const previous of ['off', undefined, agent === 'plm' ? 'auto' : 'plm']) {
      await sendResearchMessage(agent, 'fixture', [...pair(agent), ...pair(previous), ...pair(agent)], 'question');
      const {url, options} = calls.at(-1);
      assert.equal(url, '/api/research-agents');
      assert.equal(options.method, 'POST');
      assert.equal(options.headers.Authorization, 'Bearer fixture');
      assert.equal(options.headers['Content-Type'], 'application/json');
      assert.match(options.headers['Idempotency-Key'], /^[0-9a-f-]{36}$/);
      assert.deepEqual(JSON.parse(options.body), {agent, messages:[
        {role:'user',content:'user'}, {role:'assistant',content:'assistant'}, {role:'user',content:'question'},
      ]});
    }
  }
  assert.equal(new Set(calls.map(c => c.options.headers['Idempotency-Key'])).size, 12);
});

test('agent context respects both UTF-8 byte and turn limits without dropping the new prompt', () => {
  const { sendResearchMessage } = loadClient('lib/research-agent-client.ts', {}, (_, options) => options.body);
  for (const char of ['a', '界']) {
    const turns = Array.from({length: 20}, (_, i) => ({role:i%2?'assistant':'user', text:char.repeat(4000), researchAgent:'auto'}));
    const body = sendResearchMessage('auto', 'fixture', turns, 'next');
    const {messages} = JSON.parse(body);
    assert.ok(Buffer.byteLength(body) <= 48000);
    assert.equal(messages.length, char === 'a' ? 11 : 3);
    assert.equal(messages.at(-1).content, 'next');
  }
});

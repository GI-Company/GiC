// Run with: node --test scripts/verify-conversion.cjs
// Exercise real TypeScript modules with fake browser/storage/network boundaries.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const ts = require('typescript');
const root = path.resolve(__dirname, '..');

function harness(storage = new Map(), clock = Date) {
  const events = [];
  const handlers = new Map();
  const cache = new Map();
  const h = { storage, events, fetch: async () => { throw Error('Unexpected network call'); } };
  h.window = {
    location: { pathname: '/intent', origin: 'https://globalintentcompany.space' },
    posthog: { capture: (name, properties) => events.push({ name, properties }) },
    addEventListener: (name, fn) => { if (!handlers.has(name)) handlers.set(name, new Set()); handlers.get(name).add(fn); },
    dispatchEvent: (event) => { for (const fn of handlers.get(event.type) || []) fn(event); },
  };
  h.load = (name) => {
    const file = path.join(root, name.replace(/^@\//, '') + '.ts');
    if (cache.has(file)) return cache.get(file);
    const exports = {}; cache.set(file, exports);
    const source = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    vm.runInNewContext(source, {
      exports, require: h.load, window: h.window, process: { env: {} }, URL, Date: clock, Event, AbortSignal,
      localStorage: { getItem: k => storage.get(k) || null, setItem: (k,v) => storage.set(k,v), removeItem: k => storage.delete(k) },
      fetch: (...args) => h.fetch(...args),
    }, { filename: file });
    return exports;
  };
  return h;
}

test('paid and enhanced choices survive signup and return to the same pricing card', () => {
  const h=harness(), c=h.load('lib/checkout-intent');
  for (const plan of ['paid','enhanced']) {
    const signup=new URL(c.signupForPlan(plan),'https://example.com');
    assert.equal(signup.searchParams.get('plan'),plan);
    assert.equal(signup.searchParams.get('signup'),'1');
    assert.equal(new URL(c.pricingForPlan(c.checkoutPlan(signup.searchParams.get('plan'))),'https://example.com').searchParams.get('plan'),plan);
  }
  assert.equal(c.checkoutPlan('https://attacker.example'),null);
  assert.equal(c.checkoutPlan('free'),null);
});

test('guest goes through authentication without starting a checkout', async () => {
  const h=harness(); assert.equal(await h.load('lib/checkout-intent').checkoutAccessToken(),null);
});

test('a valid stored token is reused without another refresh', async () => {
  const h=harness(); h.storage.set('gic-loosemouth-session',JSON.stringify({access_token:'valid-test-token',expires_at:Date.now()/1000+3600}));
  assert.equal(await h.load('lib/checkout-intent').checkoutAccessToken(),'valid-test-token');
});

test('expired session refreshes before checkout and persists the rotated token', async () => {
  const h=harness(); h.storage.set('gic-loosemouth-session',JSON.stringify({access_token:'expired-test-token',refresh_token:'refresh-fixture',expires_at:1}));
  h.fetch=async (url,options) => {
    assert.ok(url.endsWith('/auth/v1/token?grant_type=refresh_token'));
    assert.equal(JSON.parse(options.body).refresh_token,'refresh-fixture');
    return {ok:true,json:async()=>({access_token:'new-test-token',refresh_token:'rotated-fixture',expires_in:3600})};
  };
  assert.equal(await h.load('lib/checkout-intent').checkoutAccessToken(),'new-test-token');
  const stored=JSON.parse(h.storage.get('gic-loosemouth-session'));assert.equal(stored.access_token,'new-test-token');assert.ok(stored.expires_at>Date.now()/1000);
});

test('rejected refresh returns to authentication; temporary failure preserves the session', async () => {
  const h=harness(); const saved=JSON.stringify({access_token:'test',refresh_token:'fixture',expires_at:1});
  h.storage.set('gic-loosemouth-session',saved);h.fetch=async()=>({ok:false,status:401});
  assert.equal(await h.load('lib/checkout-intent').checkoutAccessToken(),null);assert.ok(!h.storage.has('gic-loosemouth-session'));
  h.storage.set('gic-loosemouth-session',saved);h.fetch=async()=>({ok:false,status:503});
  await assert.rejects(()=>h.load('lib/checkout-intent').checkoutAccessToken(),/try again/);
  assert.equal(h.storage.get('gic-loosemouth-session'),saved);
});

test('conversion events wait for privacy resolution and never bypass paid opt-out', () => {
  const h=harness(),privacy=h.load('lib/workspace-privacy'),tracking=h.load('lib/conversion-events');
  tracking.trackConversion('gic_answer_received',{access:'guest'});assert.equal(h.events.length,0);
  privacy.setWorkspaceAnalytics(false);assert.equal(h.events.length,0);
  tracking.trackConversion('gic_checkout_started',{plan:'paid'});assert.equal(h.events.length,0);
  privacy.setWorkspaceAnalytics(true);assert.equal(h.events.length,0,'opted-out queue must not replay');
  tracking.trackConversion('gic_auth_success',{method:'email',email:'PRIVATE_FIXTURE',password:'PRIVATE_FIXTURE',prompt:'PRIVATE_FIXTURE'});
  assert.equal(h.events.length,1);assert.equal(JSON.stringify(h.events).includes('PRIVATE_FIXTURE'),false);
  assert.equal(h.events[0].properties.method,'email');
  privacy.setWorkspaceAnalytics(null);assert.equal(privacy.analyticsAllowed(),false);
});

test('analytics outages cannot block a successful signup or checkout', () => {
  const h=harness();h.load('lib/workspace-privacy').setWorkspaceAnalytics(true);h.window.posthog.capture=()=>{throw Error('SDK failure')};
  assert.doesNotThrow(()=>h.load('lib/conversion-events').trackConversion('gic_checkout_started',{plan:'enhanced'}));
});

test('tool funnel events strip content and continue respecting paid opt-out', () => {
  const h=harness(),privacy=h.load('lib/workspace-privacy'),events=h.load('lib/conversion-events');
  privacy.setWorkspaceAnalytics(true);
  events.trackConversion('gic_run_completed',{tool:'facts500',prompt:'private prompt',answer:'private answer',token:'secret',settings:{secret:true}});
  assert.deepEqual(Object.keys(h.events[0].properties),['tool']);assert.equal(h.events[0].properties.tool,'facts500');
  privacy.setWorkspaceAnalytics(false);events.trackConversion('gic_settings_shared',{tool:'rho'});assert.equal(h.events.length,1);
});

test('VirtualLab sign-in returns to the original page without initiating a payment', () => {
  const h = harness();
  const { labSignIn, labReturn } = h.load('lib/checkout-intent');
  const expected = {
    'virtual-lab-demo': '/virtual-lab/demo',
    'virtual-lab-research': '/virtual-lab/research',
    'virtual-lab-beta': '/virtual-lab/beta#feedback',
    'virtual-lab-plans': '/virtual-lab/plans',
  };
  for (const [key, destination] of Object.entries(expected)) {
    const link = new URL(labSignIn(key), h.window.location.origin);
    assert.equal(link.pathname, '/intent');
    assert.equal(link.searchParams.get('signin'), '1');
    assert.equal(link.searchParams.has('plan'), false);
    const selection = labReturn(link.searchParams.get('return_to'));
    assert.equal(selection.key, key);
    assert.equal(selection.path, destination);
  }
  for (const invalid of [null, '', '__proto__', 'constructor', 'toString', '//example.com', 'https://example.com', 'virtual-lab-plans?checkout=success']) {
    assert.equal(labReturn(invalid), null);
  }
});

test('VirtualLab monthly plans require exactly one month per Stripe billing interval', async () => {
  const load = require('./load-typescript.cjs');
  const env = {
    STRIPE_SECRET_KEY: require('node:crypto').randomUUID(),
    VLAB_STRIPE_RESEARCHER_PRICE_ID: 'price_Researcher',
    VLAB_STRIPE_LABORATORY_PRICE_ID: 'price_Laboratory',
  };
  for (const count of [1, 3, 12, 0, undefined, '1']) {
    const billing = load('lib/virtual-lab-billing.ts', env, async url => Response.json({
      id: new URL(url).pathname.split('/').pop(),
      active: true, currency: 'usd', unit_amount: 1000,
      recurring: { interval: 'month', interval_count: count, usage_type: 'licensed' },
    }));
    for (const tier of ['researcher', 'laboratory']) {
      const price = await billing.stripePrice(tier);
      assert.equal(Boolean(price), count === 1, tier + ' interval_count=' + String(count));
    }
  }
});

test('VirtualLab webhook checks the retrieved subscription before granting access', async () => {
  const { createHmac, randomUUID } = require('node:crypto');
  const load = require('./load-typescript.cjs');
  const env = {
    VLAB_STRIPE_WEBHOOK_SECRET: randomUUID(), STRIPE_SECRET_KEY: randomUUID(),
    SUPABASE_SECRET_KEY: randomUUID(),
    VLAB_STRIPE_RESEARCHER_PRICE_ID: 'price_Researcher',
    VLAB_STRIPE_LABORATORY_PRICE_ID: 'price_Laboratory',
  };
  const monthly = { interval: 'month', interval_count: 1, usage_type: 'licensed' };
  const writes = [];
  let subscription;
  const { POST } = load('app/api/virtual-lab/billing/webhook/route.ts', env, async (url, options) => {
    const path = new URL(url).pathname;
    if (path === '/v1/subscriptions/sub_test') return Response.json(subscription);
    if (path === '/rest/v1/virtual_lab_billing_entitlements' && options.method === 'POST') {
      writes.push(JSON.parse(options.body));
    }
    return Response.json([]);
  });
  for (const plan of ['researcher', 'laboratory']) {
    const metadata = { vlab_user_id: randomUUID(), vlab_plan: plan };
    const id = env['VLAB_STRIPE_' + plan.toUpperCase() + '_PRICE_ID'];
    for (const [status, recurring, tier] of [
      ['active', monthly, plan],
      ['active', { ...monthly, interval_count: 3 }, null],
      ['trialing', { ...monthly, interval: 'year' }, null],
      ['active', { ...monthly, interval_count: '1' }, null],
      ['active', undefined, null],
      ['trialing', monthly, plan],
      ['canceled', { ...monthly, interval_count: 3 }, 'inactive'],
    ]) {
      writes.length = 0;
      subscription = { id: 'sub_test', customer: 'cus_test', metadata, status,
        items: { data: [{ price: { id, recurring } }] } };
      const checkout = status === 'active';
      const body = JSON.stringify({ id: randomUUID(),
        type: checkout ? 'checkout.session.completed' : 'customer.subscription.updated',
        data: { object: checkout ? { mode: 'subscription', subscription: 'sub_test', metadata } : subscription },
      });
      const t = Math.floor(Date.now() / 1000);
      const signature = createHmac('sha256', env.VLAB_STRIPE_WEBHOOK_SECRET).update(t + '.' + body).digest('hex');
      const response = await POST(new Request('https://example.com', {
        method: 'POST', body, headers: { 'stripe-signature': 't=' + t + ',v1=' + signature },
      }));
      assert.equal(response.status, 200);
      assert.deepEqual(writes.map(row => row.tier), tier ? [tier] : [], JSON.stringify({ plan, status, recurring }));
    }
  }
});

function expiredSession() {
  const h = harness();
  const { checkoutAccessToken, AUTH_STORAGE_KEY: key } = h.load('lib/checkout-intent');
  const saved = JSON.stringify({ access_token: 'old', refresh_token: 'fixture', expires_at: 1 });
  h.storage.set(key, saved);
  const rotated = { access_token: 'rotated', refresh_token: 'next', expires_in: 3600 };
  return { h, key, saved, rotated, read: checkoutAccessToken };
}

test('overlapping research and plan access share one session rotation', async () => {
  const { h, read, rotated } = expiredSession();
  let requests = 0;
  h.fetch = async () => {
    requests++;
    return { ok: true, json: async () => rotated };
  };
  assert.deepEqual(await Promise.all([read(), read()]), ['rotated', 'rotated']);
  assert.equal(requests, 1);
});

test('signing out while a refresh response is parsed cannot restore a session', async () => {
  const { h, key, read, rotated } = expiredSession();
  h.fetch = async () => ({ ok: true, json: async () => {
    h.storage.delete(key);
    return rotated;
  } });
  assert.equal(await read(), null);
  assert.equal(h.storage.has(key), false);
});

test('a stale refresh cannot erase, replace or return another sign-in', async () => {
  for (const status of [200, 400, 401]) {
    const { h, key, read, rotated } = expiredSession();
    const newer = JSON.stringify({ access_token: 'newer', expires_at: Date.now() / 1000 + 3600 });
    h.fetch = async () => {
      h.storage.set(key, newer);
      return { ok: status === 200, status, json: async () => rotated };
    };
    assert.equal(await read(), null);
    assert.equal(h.storage.get(key), newer);
    assert.equal(await read(), 'newer');
  }
});

test('after a temporary refresh failure a later request can recover', async () => {
  const { h, key, read, saved, rotated } = expiredSession();
  h.fetch = async () => ({ ok: false, status: 503 });
  await assert.rejects(read(), /try again/);
  assert.equal(h.storage.get(key), saved);
  h.fetch = async () => ({ ok: true, json: async () => rotated });
  assert.equal(await read(), 'rotated');
});

test('a scheduled refresh cannot act on a different stored session', async () => {
  const { h, key, saved } = expiredSession();
  const { browserSession } = h.load('lib/browser-session');
  const current = JSON.stringify({ access_token: 'replacement', refresh_token: 'other', expires_at: 1 });
  h.storage.set(key, current);
  let requests = 0;
  h.fetch = async () => { requests++; return { ok: false, status: 401 }; };
  assert.equal(await browserSession(JSON.parse(saved)), null);
  assert.equal(requests, 0);
  assert.equal(h.storage.get(key), current);
});

test('an earlier session cannot consume or cancel a newer pending refresh', async () => {
  const { h, key, read, rotated } = expiredSession();
  const pending = [];
  h.fetch = () => new Promise(resolve => pending.push(resolve));
  const first = read();
  h.storage.set(key, JSON.stringify({ access_token: 'replacement', refresh_token: 'other', expires_at: 1 }));
  const second = read();
  assert.equal(pending.length, 2);
  pending[0]({ ok: false, status: 401 });
  assert.equal(await first, null);
  const third = read();
  assert.equal(pending.length, 2);
  pending[1]({ ok: true, json: async () => rotated });
  assert.deepEqual(await Promise.all([second, third]), ['rotated', 'rotated']);
});

function twoTabs() {
  const storage = new Map(), locks = new Map();
  const manager = {
    request(name, work) {
      const result = (locks.get(name) || Promise.resolve()).then(work);
      locks.set(name, result.catch(() => {}));
      return result;
    },
  };
  return [1, 2].map(() => {
    const h = harness(storage);
    h.window.navigator = { locks: manager };
    return { h, ...h.load('lib/browser-session') };
  });
}

test('two tabs serialize rotation and a stale timer reuses the newer same-account session', async () => {
  const [a, b] = twoTabs();
  const prior = { access_token: 'before', refresh_token: 'prior', expires_at: 1, user: { id: 'same' } };
  const next = { access_token: 'after', refresh_token: 'rotated', expires_in: 3600, user: prior.user };
  await a.saveBrowserSession(prior);
  let requests = 0;
  a.h.fetch = b.h.fetch = async () => {
    requests++;
    return { ok: true, json: async () => next };
  };
  const sessions = await Promise.all([a.browserSession(), b.browserSession()]);
  assert.deepEqual(sessions.map(s => s?.access_token), ['after', 'after']);
  assert.equal((await b.browserSession(prior))?.access_token, 'after');
  assert.equal(requests, 1);
});

test('another tab can sign out or change accounts before a pending rotation commits', async () => {
  for (const status of [200, 401]) {
    for (const replacement of [null, { access_token: 'other-user', expires_at: Date.now() / 1000 + 3600, user: { id: 'other' } }]) {
      const [a, b] = twoTabs();
      const user = { id: 'first' };
      await a.saveBrowserSession({ access_token: 'old', refresh_token: 'prior', expires_at: 1, user });
      a.h.fetch = async () => {
        await b.saveBrowserSession(replacement);
        return { ok: status === 200, status, json: async () => ({ access_token: 'after', refresh_token: 'rotated', user }) };
      };
      assert.equal(await a.browserSession(), null);
      assert.equal((await b.browserSession())?.access_token, replacement?.access_token);
    }
  }
});

test('an aborted refresh releases the pending request and preserves the previous session', async () => {
  const { h, key, read, saved, rotated } = expiredSession();
  h.fetch = async (_, options) => {
    assert.ok(options.signal instanceof AbortSignal);
    throw new DOMException('Timed out', 'TimeoutError');
  };
  await assert.rejects(read(), { name: 'TimeoutError' });
  assert.equal(h.storage.get(key), saved);
  h.fetch = async () => ({ ok: true, json: async () => rotated });
  assert.equal(await read(), 'rotated');
});

test('blocked storage and malformed session data surface a safe recovery error', async () => {
  const bad = harness();
  const { AUTH_STORAGE_KEY, browserSession } = bad.load('lib/browser-session');
  for (const raw of ['not json', '{}', 'null']) {
    bad.storage.set(AUTH_STORAGE_KEY, raw);
    await assert.rejects(browserSession(), /^Error: Unable to read your saved session/);
  }
  bad.storage.get = () => { throw Error('blocked'); };
  await assert.rejects(browserSession(), /Unable to read your saved session/);
});

test('a suspended timer renews the latest same-account credentials when those too are expiring', async () => {
  const [a, b] = twoTabs();
  const user = { id: 'same' };
  const prior = { access_token: 'before', refresh_token: 'prior', expires_at: 1, user };
  await b.saveBrowserSession({ access_token: 'intermediate', refresh_token: 'latest', expires_at: Date.now() / 1000 + 30, user });
  let requests = 0;
  a.h.fetch = async (_, options) => {
    requests++;
    assert.equal(JSON.parse(options.body).refresh_token, 'latest');
    return { ok: true, json: async () => ({ access_token: 'renewed', refresh_token: 'after', expires_in: 3600, user }) };
  };
  assert.equal((await a.browserSession(prior))?.access_token, 'renewed');
  assert.equal(requests, 1);
  assert.equal((await b.browserSession())?.access_token, 'renewed');
});

test('an old timer stops after sign-out even if its own access token has time left', async () => {
  const [a, b] = twoTabs();
  const prior = { access_token: 'before', refresh_token: 'prior', expires_at: Date.now() / 1000 + 30, user: { id: 'first' } };
  await a.saveBrowserSession(prior);
  await b.saveBrowserSession(null);
  assert.equal(await a.browserSession(prior), null);
  assert.equal(a.h.storage.has(a.AUTH_STORAGE_KEY), false);
});

test('sign-out from an older tab clears a matching rotation but leaves a different account alone', async () => {
  const [a, b] = twoTabs();
  const prior = { access_token: 'before', refresh_token: 'prior', user: { id: 'first' } };
  for (const id of ['second', 'first']) {
    const current = { access_token: 'after', refresh_token: 'rotated', user: { id } };
    await b.saveBrowserSession(current);
    await a.clearBrowserSession(prior);
    if (id === 'second') assert.equal(b.h.storage.get(b.AUTH_STORAGE_KEY), JSON.stringify(current));
    else assert.equal(b.h.storage.has(b.AUTH_STORAGE_KEY), false);
  }
});

test('restoring a workspace without Web Locks follows only same-account rotations', async () => {
  const h = harness();
  const { workspaceSession, saveBrowserSession } = h.load('lib/browser-session');
  const previous = { access_token: 'original', refresh_token: 'initial', expires_at: Date.now()/1000 + 3600, user: { id: 'first' } };
  await saveBrowserSession(previous);
  assert.equal(await workspaceSession(previous), previous);
  const rotated = { ...previous, access_token: 'new', refresh_token: 'next' };
  await saveBrowserSession(rotated);
  assert.equal((await workspaceSession(previous))?.access_token, 'new');
  for (const replacement of [{ ...rotated, user: { id: 'second' } }, { ...previous, user: undefined }, null]) {
    await saveBrowserSession(replacement);
    assert.equal(await workspaceSession(previous), null);
  }
});

test('a restored workspace cannot follow a rotation without a verified account match', async () => {
  const h = harness();
  const { AUTH_STORAGE_KEY, workspaceSession, saveBrowserSession } = h.load('lib/browser-session');
  const previous = { access_token: 'original', refresh_token: 'initial' };
  await saveBrowserSession({ ...previous, access_token: 'changed' });
  assert.equal(await workspaceSession(previous), null);
  h.storage.set(AUTH_STORAGE_KEY, '{');
  await assert.rejects(workspaceSession(previous), /Unable to read/);
});

test('a restored workspace refreshes expired credentials immediately and respects sign-out during renewal', async () => {
  for (const signOut of [false, true]) {
    const h = harness();
    const { workspaceSession, saveBrowserSession } = h.load('lib/browser-session');
    const previous = { access_token: 'first', refresh_token: 'before', expires_at: 1, user: { id: 'same' } };
    await saveBrowserSession({ ...previous, access_token: 'expired', refresh_token: 'latest' });
    let finish;
    h.fetch = (_, options) => {
      assert.equal(JSON.parse(options.body).refresh_token, 'latest');
      return new Promise(resolve => { finish = resolve; });
    };
    const restored = workspaceSession(previous);
    assert.equal(typeof finish, 'function');
    if (signOut) await saveBrowserSession(null);
    finish({ ok: true, json: async () => ({ access_token: 'fresh', refresh_token: 'next', expires_in: 3600, user: previous.user }) });
    const result = await restored;
    if (signOut) assert.equal(result, null);
    else assert.equal(result.access_token, 'fresh');
  }
});

function intentHandler(name) {
  const source = fs.readFileSync(path.join(root, 'components/intent/IntentClient.tsx'), 'utf8');
  const file = ts.createSourceFile('IntentClient.tsx', source, ts.ScriptTarget.Latest, true);
  function find(node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) return node;
    return ts.forEachChild(node, find);
  }
  return ts.transpileModule(find(file).getText(file), {
    compilerOptions: {target: ts.ScriptTarget.ES2022},
  }).outputText;
}

function sessionHarness() {
  const ignore = () => {};
  let finish;
  const reply = new Promise(resolve => { finish = resolve; });
  const state = {
    message:'Hello', busy:false, canSend:true, researchAgent:'off', researchMode:false,
    setSearch:ignore, AbortController, workspaceMode:false, imageTask:{current:null}, imageInputRef:{current:null}, multimodal:true,
    setPreparingImage:value => { state.preparingImage = value; },
    imageAttachment:null, sessionRevision:{current:0}, hasSentRef:{}, model:'fast', turns:[], accessToken:null,
    workspaceAgent:false, sessionId:null, search:false, billingReady:false, accountUserId:null,
    fetch:() => reply, intentSender:{reset:ignore, post:async () => {
      const response = await reply;
      return {response, data:await response.json()};
    }},
    crypto, trackConversion:ignore, setMessage:ignore, setImageAttachment:ignore,
    billing:{tier:'free', limit:5},
    setReportedLimit:value => { state.limit = value; },
    setQuotaRemaining:value => { state.remaining = value; },
    setQuotaResetAt:value => { state.reset = value; },
    setUpgradeNotice:value => { state.notice = value; },
    setBusy:value => { state.busy = value; },
    setSessionId:value => { state.sessionId = value; },
    setTurns:update => { state.turns = typeof update === 'function' ? update(state.turns) : update; },
    setError:ignore, setFeedbackDraft:ignore, setFeedbackError:ignore,
    setActiveConversationId:ignore, textareaRef:{current:null},
  };
  const handlers = vm.runInNewContext(
    ['send', 'newChat', 'openConversation', 'attachImage', 'clearImage'].map(intentHandler).join('\n') +
    '\n({send, newChat, openConversation, attachImage})', state);
  return {state, finish, submit: () => handlers.send({preventDefault:ignore}), ...handlers};
}

test('late image errors cannot clear a replacement or end its preparation', async () => {
  const {state, attachImage} = sessionHarness();
  state.setImageAttachment = value => { state.imageAttachment = value; };
  const queue = [];
  state.optimizeImageFile = (_, signal) => new Promise((resolve, reject) => queue.push({resolve, reject, signal}));
  state.setError = error => { state.error = error; };
  const first = attachImage({name:'first'});
  const second = attachImage({name:'second'});
  const latest = attachImage({name:'latest'});
  assert.equal(queue[0].signal.aborted, true);
  assert.equal(queue[1].signal.aborted, true);
  assert.equal(queue[2].signal.aborted, false);
  queue[0].reject(Error('old failure'));
  await first;
  assert.equal(state.preparingImage, true);
  queue[2].resolve('new data');
  await latest;
  queue[1].reject(Error('another old failure'));
  await second;
  assert.equal(state.error, '');
  assert.equal(state.preparingImage, false);
  assert.equal(state.imageAttachment.name, 'latest');
  assert.equal(state.imageAttachment.dataUrl, 'new data');
});

test('New session detaches late INTENT replies and errors without blocking a newer request', async () => {
  for (const status of [200, 503]) {
    const {state, submit, newChat, finish} = sessionHarness();
    const pending = submit();
    assert.equal(state.busy, true);
    newChat();
    assert.equal(state.busy, false);
    state.message = 'Next';
    state.fetch = () => new Promise(() => {});
    state.intentSender.post = state.fetch;
    state.setError = error => { state.error = error; };
    void submit();
    finish(Response.json({answer:'Old reply', session_id:'original'}, {status}));
    await pending;
    assert.deepEqual(Array.from(state.turns, turn => turn.text), ['Next']);
    assert.equal(state.busy, true);
    assert.equal(state.error, '');
    assert.equal(state.sessionId, null);
  }
});

test('a pending history load cannot take over a new submission', async () => {
  const {state, submit, openConversation, finish} = sessionHarness();
  state.accountUserId = 'fixture';
  state.setHistoryError = error => { state.historyError = error; };
  state.loadMessages = async () => [{role:'user', content:'Old chat'}];
  state.setModel = () => {};
  const loading = openConversation({id:'old', inference_session_id:'old'});
  const pending = submit();
  await loading;
  assert.equal(state.historyError, '');
  assert.equal(state.sessionId, null);
  assert.deepEqual(Array.from(state.turns, turn => turn.text), ['Hello']);
  finish(Response.json({error:'Unavailable'}, {status:503}));
  await pending;
  assert.equal(state.busy, false);
});

test('INTENT delivers counted responses even when upgrade preferences are blocked', async () => {
  const handler = intentHandler('send');
  const denied = () => { throw new Error('Storage denied'); };
  const notice = harness({get: denied, set: denied}).load('lib/intent-upgrade-notice');
  for (const count of [1, 5, 6]) {
    let turns = [], remaining, error;
    const response = Response.json({answer:'Delivered', session_id:'session'}, {
      headers: {'X-RateLimit-Remaining': String(count)},
    });
    const ignore = () => {};
    const send = vm.runInNewContext(handler + '\nsend', {
      ...notice, message:'Hello', busy:false, canSend:true, researchAgent:'off', researchMode:false,
      imageAttachment:null, sessionRevision:{current:0}, hasSentRef:{}, model:'fast', turns, accessToken:'fixture', billing:{tier:'free',limit:10},
      workspaceAgent:false, sessionId:null, search:false, billingReady:false, accountUserId:null,
      fetch:async () => response, intentSender:{post:async () => ({response, data:await response.json()})},
      crypto, localStorage:{getItem:denied}, trackConversion:ignore, setMessage:ignore,
      setBusy:ignore, setImageAttachment:ignore, setSessionId:ignore, setUpgradeNotice:ignore,
      setTurns:update => { turns = update(turns); }, setError:value => { error = value; },
      setQuotaResetAt:ignore, setReportedLimit:ignore, setQuotaRemaining:value => { remaining = value; },
    });
    await send({preventDefault:ignore});
    assert.equal(error, '');
    assert.equal(remaining, count);
    assert.equal(turns.at(-1)?.role, 'assistant');
    assert.equal(turns.at(-1)?.text, 'Delivered');
  }
  assert.doesNotThrow(() => notice.rememberUpgradeDismissal());
});

test('upgrade dismissal survives a failed write in memory and expires after three days on disk', () => {
  const full = harness({get: () => null, set: () => { throw new Error('Full'); }}).load('lib/intent-upgrade-notice');
  assert.equal(full.shouldShowUpgradeNotice(), true);
  full.rememberUpgradeDismissal();
  assert.equal(full.shouldShowUpgradeNotice(), false);

  const storage = new Map();
  let now = Date.UTC(2026, 11, 26);
  const reload = () => harness(storage, {now: () => now}).load('lib/intent-upgrade-notice');
  reload().rememberUpgradeDismissal();
  assert.equal(reload().shouldShowUpgradeNotice(), false);
  now += 3 * 86400000 - 1;
  assert.equal(reload().shouldShowUpgradeNotice(), false);
  now += 2;
  assert.equal(reload().shouldShowUpgradeNotice(), true);
});

test('refresh cannot replace a known account with missing or mismatched identity', async () => {
  for (const user of [undefined, {}, {id:'other'}]) {
    const { h, key, read, rotated } = expiredSession();
    const { workspaceSession } = h.load('lib/browser-session');
    const prior = { ...JSON.parse(h.storage.get(key)), user:{id:'original'} };
    const saved = JSON.stringify(prior);
    h.storage.set(key, saved);
    let requests = 0;
    h.fetch = async () => {
      requests++;
      return {ok:true, json:async () => ({...rotated, user})};
    };
    const results = await Promise.allSettled([workspaceSession(prior, true), read()]);
    assert.deepEqual(results.map(r => r.status), ['rejected', 'rejected']);
    assert.equal(requests, 1);
    assert.equal(h.storage.get(key), saved);
    h.fetch = async () => ({ok:true, json:async () => ({...rotated, user:prior.user})});
    assert.equal(await read(), 'rotated');
    assert.equal(JSON.parse(h.storage.get(key)).user.id, prior.user.id);
  }
});

test('invalid refreshed credentials never overwrite a recoverable session', async () => {
  for (const field of ['access_token', 'refresh_token']) {
    for (const value of ['  ', 42, {}]) {
      const { h, key, read, saved, rotated } = expiredSession();
      h.fetch = async () => ({ok:true, json:async () => ({...rotated, [field]:value})});
      await assert.rejects(read(), /could not be refreshed/);
      assert.equal(h.storage.get(key), saved);
    }
  }
});

test('invalid refresh can recover only a newer fresh rotation of the same account', async () => {
  for (const scenario of ['same', 'expired', 'other', 'signed-out', 'unchanged']) {
    const { h, key, rotated } = expiredSession();
    const { browserSession } = h.load('lib/browser-session');
    const prior = {access_token:'prior', refresh_token:'previous', user:{id:'original'}, expires_at:Date.now()/1000 + 3600};
    const current = scenario === 'unchanged' ? prior : {
      access_token:'winner', refresh_token:'next', user:{id:scenario === 'other' ? 'different' : 'original'},
      expires_at:scenario === 'expired' ? 1 : prior.expires_at,
    };
    h.storage.set(key, JSON.stringify(prior));
    h.fetch = async () => ({ok:true, json:async () => {
      if (scenario === 'signed-out') h.storage.delete(key);
      else h.storage.set(key, JSON.stringify(current));
      return {...rotated, user:{id:'unexpected'}};
    }});
    const result = browserSession(prior);
    if (scenario === 'same') assert.equal((await result).access_token, 'winner');
    else await assert.rejects(result, /could not be refreshed/);
    assert.equal(h.storage.get(key), scenario === 'signed-out' ? undefined : JSON.stringify(current));
  }
});

test('refresh rejects unusable expiry without replacing the saved session', async () => {
  for (const expiry of [
    {expires_in:'3600'}, {expires_in:0}, {expires_in:-1}, {expires_in:1e30},
    {expires_at:'invalid'}, {expires_at:1}, {expires_at:0}, {expires_at:null},
  ]) {
    const { h, key, read, saved, rotated } = expiredSession();
    h.fetch = async () => ({ok:true, json:async () => ({...rotated, ...expiry})});
    await assert.rejects(read(), /could not be refreshed/);
    assert.equal(h.storage.get(key), saved);
    h.fetch = async () => ({ok:true, json:async () => rotated});
    assert.equal(await read(), 'rotated');
  }
});

test('INTENT only displays confirmed balances after request failures', async () => {
  const reset = '2030-01-01T00:00:00Z';
  for (const [status, count] of [[503,null], [409,null], [429,null], [0,null], [502,2], [429,0]]) {
    const {state, submit, finish} = sessionHarness();
    Object.assign(state, {remaining:3, limit:5, reset:'old', notice:true});
    if (!status) state.intentSender.post = async () => { throw new Error('offline'); };
    else finish(Response.json({error:'Unavailable'}, {status, headers:count === null ? {} : {
      'X-RateLimit-Remaining':String(count), 'X-RateLimit-Limit':'5', 'X-RateLimit-Reset':reset,
    }}));
    await submit();
    assert.equal(state.remaining, count, 'status ' + status);
    assert.equal(state.reset, count === null ? null : reset);
    assert.equal(state.limit, count === null ? null : 5);
    assert.equal(state.notice, false);
    assert.equal(state.busy, false);
  }
});

test('billing status reports an outage without downgrading an authenticated user', async () => {
  const load = require('./load-typescript.cjs');
  const request = new Request('https://example.test/api/billing/status', {
    headers: { Authorization: 'Bearer fixture' },
  });
  for (const responses of [
    [new Response(null, { status: 503 })],
    [Response.json({ id: 'fixture' }), new Response(null, { status: 503 })],
    [Response.json({ id: 'fixture' }), Response.json({ error: 'upstream failure' })],
    [Response.json({ id: 42 })],
    [Response.json({ id: 'fixture' }), Response.json([{ tier: 'paid', subscription_status: null }])],
    [Response.json({ id: 'fixture' }), Response.json([{ tier: 'paid', subscription_status: 'unknown' }])],
  ]) {
    let calls = 0;
    const { GET } = load('app/api/billing/status/route.ts',
      { SUPABASE_SECRET_KEY: require('node:crypto').randomUUID() }, async () => {
        assert.ok(calls < responses.length, 'unexpected additional upstream request');
        return responses[calls++];
      });
    const response = await GET(request);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal('tier' in await response.json(), false);
    assert.equal(calls, responses.length);
  }
});

test('billing status distinguishes guest, rejected session, and verified entitlements', async () => {
  const load = require('./load-typescript.cjs');
  const env = { SUPABASE_SECRET_KEY: require('node:crypto').randomUUID() };
  const url = 'https://example.test/api/billing/status';
  const request = new Request(url, { headers: { Authorization: 'Bearer fixture' } });
  const guest = await load('app/api/billing/status/route.ts', env).GET(new Request(url));
  assert.deepEqual(await guest.json(), { authenticated: false, tier: 'free', limit: 5 });
  const denied = await load('app/api/billing/status/route.ts', env,
    async () => new Response(null, { status: 401 })).GET(request);
  assert.equal(denied.status, 401);
  for (const [row, tier, limit, workbench] of [
    [null, 'free', 10, 'none'],
    [{ tier: 'paid', subscription_status: 'canceled' }, 'free', 10, 'none'],
    [{ tier: 'paid', subscription_status: 'active' }, 'paid', 100, 'reports'],
    [{ tier: 'enhanced', subscription_status: 'trialing' }, 'enhanced', 300, 'full'],
  ]) {
    const calls = [];
    const { GET } = load('app/api/billing/status/route.ts', env, async (target, init) => {
      assert.equal(init.redirect, 'error');
      assert.ok(init.signal);
      calls.push(target.pathname);
      if (calls.length === 1) return Response.json({ id: 'fixture' });
      assert.equal(target.searchParams.get('user_id'), 'eq.fixture');
      return Response.json(row ? [row] : []);
    });
    const response = await GET(request);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const data = await response.json();
    assert.deepEqual([data.authenticated, data.tier, data.limit, data.workbench],
      [true, tier, limit, workbench]);
    assert.deepEqual(calls, ['/auth/v1/user', '/rest/v1/loosemouth_billing_entitlements']);
  }
});

const mockBillingKey = 'test-only';
async function checkoutWithLookup(lookup, credentials = { SUPABASE_SECRET_KEY: mockBillingKey }, tier = 'paid') {
  const sessions = [];
  const env = { ...credentials, STRIPE_SECRET_KEY: mockBillingKey, NEXT_PUBLIC_SUPABASE_URL: 'https://database.test' };
  const { POST } = require('./load-typescript.cjs')('app/api/billing/checkout/route.ts', env, async (url, init) => {
    const target = new URL(url);
    if (target.pathname === '/auth/v1/user') return Response.json({ id: 'account' });
    if (target.pathname === '/rest/v1/rpc/reserve_loosemouth_checkout') {
      assert.equal(JSON.parse(init.body).p_user, 'account');
      const response = await lookup();
      if (!response.ok) return response;
      return Response.json({ state: 'reserved', tier, session: null,
        attempt: '00000000-0000-4000-8000-000000000000', history: await response.json() });
    }
    if (target.pathname === '/rest/v1/loosemouth_checkout_slots') return Response.json([{ session_id: 'cs_test' }]);
    assert.equal(target.href, 'https://api.stripe.com/v1/checkout/sessions');
    sessions.push(init.body);
    return Response.json({ url: 'https://checkout.stripe.com/test', mode: 'subscription', status: 'open',
      id: 'cs_test', client_reference_id: 'account', metadata: { tier } });
  });
  const { NextRequest } = require('next/server');
  const response = await POST(new NextRequest('https://gic.test/api/billing/checkout', {
    method: 'POST', headers: { authorization: 'Bearer test-only' }, body: JSON.stringify({ tier }),
  }));
  return { response, sessions };
}

test('LooseMouth checkout stops before Stripe when billing history cannot be verified', async () => {
  for (const [lookup, credentials] of [
    [() => new Response('private failure', { status: 503 })],
    [() => { throw Error('private failure'); }],
    [() => new Response('not JSON')],
    [() => Response.json({})],
    [() => Response.json([null])],
    [() => Response.json([{ subscription_status: 'canceled' }])],
    [() => Response.json([{ stripe_customer_id: null, subscription_status: 'unknown', trial_started_at: null }])],
    [() => new Response('private failure', { status: 403 })],
    [() => Response.json([{ stripe_customer_id: null, subscription_status: 'active ', trial_started_at: null }])],
    [() => Response.json([{ stripe_customer_id: null, subscription_status: null, trial_started_at: 'invalid' }])],
    [() => Response.json([]), {}],
  ]) {
    const { response, sessions } = await checkoutWithLookup(lookup, credentials);
    assert.equal(sessions.length, 0);
    assert.equal(response.status, 503);
    assert.match((await response.json()).error, /^Unable to verify your subscription\. Please try again\.$/);
  }
});

test('LooseMouth checkout respects verified subscription and trial history', async () => {
  const first = await checkoutWithLookup(() => Response.json([]));
  assert.equal(first.response.status, 200);
  assert.equal(first.sessions[0].get('subscription_data[trial_period_days]'), '30');
  const row = { stripe_customer_id: 'cus_test', trial_started_at: '2026-01-01T00:00:00Z' };
  for (const subscription_status of ['active', 'trialing', 'canceled']) {
    const { response, sessions } = await checkoutWithLookup(
      () => Response.json([{ ...row, subscription_status }]), { SUPABASE_SERVICE_ROLE_KEY: mockBillingKey }, 'enhanced');
    if (subscription_status === 'canceled') {
      assert.equal(response.status, 200);
      assert.equal(sessions[0].get('customer'), 'cus_test');
      assert.equal(sessions[0].has('subscription_data[trial_period_days]'), false);
    } else {
      assert.equal(response.status, 409);
      assert.equal(sessions.length, 0);
    }
  }
});

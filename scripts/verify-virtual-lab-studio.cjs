const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const load = require('./load-typescript.cjs');
const { studioTierFromEntitlement, studioAvailability, studioModules, cockpitSections } =
  load('lib/virtual-lab-studio.ts');

test('legacy GIC entitlements retain Researcher workbench but never become Laboratory', () => {
  for (const tier of ['researcher','paid','enhanced']) {
    assert.equal(studioTierFromEntitlement(tier), 'researcher', tier);
  }
  assert.equal(studioTierFromEntitlement('laboratory'), 'laboratory');
  for (const tier of [undefined, null, 'free', 'admin', 'LABORATORY', {tier:'laboratory'}]) {
    assert.equal(studioTierFromEntitlement(tier), 'free');
  }
});

test('Free can run reference science without elevated privileges', () => {
  assert.equal(studioAvailability('free','overview',false), 'open');
  assert.equal(studioAvailability('free','free',false), 'open');
  assert.equal(studioAvailability('free','desktop',false), 'open');
  for (const studioModule of studioModules.filter(m => !['overview','free','desktop'].includes(m.id))) {
    assert.equal(studioAvailability('free',studioModule.id,true), 'upgrade', studioModule.id);
  }
});

test('Researcher scientific tools are available; Laboratory planner requires a real Laboratory tier', () => {
  for (const section of cockpitSections) {
    assert.equal(studioAvailability('researcher',section,false), 'open', section);
    assert.equal(studioAvailability('laboratory',section,false), 'open', section);
  }
  assert.equal(studioAvailability('researcher','laboratory',true), 'upgrade');
  assert.equal(studioAvailability('laboratory','laboratory',false), 'open');
});

test('Private project viewer is gated by the independently configured reader', () => {
  for (const tier of ['researcher','laboratory']) {
    assert.equal(studioAvailability(tier,'projects',false), 'service-off');
    assert.equal(studioAvailability(tier,'projects',true), 'open');
  }
});

test('catalog has unique entries and tiered supported tools', () => {
  const ids=studioModules.map(item=>item.id);
  assert.equal(new Set(ids).size,ids.length);
  assert.ok(ids.includes('simulation') && ids.includes('mass') && ids.includes('notebook'));
  assert.ok(ids.includes('projects') && ids.includes('laboratory'));
});

test('the actual /virtual-lab/demo page uses the unified studio entry and server feature flag', () => {
  const root=path.join(__dirname,'..');
  const page=fs.readFileSync(path.join(root,'app/virtual-lab/demo/page.tsx'),'utf8');
  const access=fs.readFileSync(path.join(root,'components/virtual-lab/VirtualLabAccess.tsx'),'utf8');
  const studio=fs.readFileSync(path.join(root,'components/virtual-lab/VirtualLabStudio.tsx'),'utf8');
  assert.match(page, /<VirtualLabAccess privateReaderEnabled=/);
  assert.match(page, /VLAB_RESEARCH_READER_ENABLED/);
  assert.match(access, /studioTierFromEntitlement\(data\.tier\)/);
  assert.match(access, /<VirtualLabStudio /);
  assert.match(studio, /<ScientificCockpit /);
  assert.match(studio, /<VirtualLabFreeWorkbench/);
  assert.match(studio, /<ResearchWorkspace/);
  assert.match(studio, /<LaboratoryPilotPlanner/);
  assert.match(studio, /setWorkspaceAnalytics\(false\)/);
});

test('server access checks separate active VirtualLab tiers without revoking legacy GIC Paid/Enhanced', () => {
  const root=path.join(__dirname,'..');
  const route=fs.readFileSync(path.join(root,'app/api/virtual-lab/route.ts'),'utf8');
  assert.match(route, /const legacyTier=await entitlement\(me\.id\)/);
  assert.match(route, /if\(isActiveVirtualLab\(vlab\)\)return/);
  assert.match(route, /if\(legacyTier==='paid'\|\|legacyTier==='enhanced'\)return/);
  assert.match(route, /aiTier:legacyTier==='enhanced'\?'enhanced'/);
  assert.match(route, /check\.aiTier==='enhanced'/);
  assert.doesNotMatch(route, /await.*update.*entitlement/i);
});

test('research selection clears parent-scoped IDs before requests are constructed', () => {
  const { selectResearchRecord } = load('lib/virtual-lab-research-view.ts');
  const initial = Object.freeze({ projectKey: 'i/a', experimentId: 'x', campaignId: 'c' });
  const select = (field, value) => ({ ...selectResearchRecord(initial, field, value) });
  assert.deepEqual(select('projectKey', 'i/b'), { projectKey: 'i/b', experimentId: '', campaignId: '' });
  assert.deepEqual(select('experimentId', 'y'), { ...initial, experimentId: 'y', campaignId: '' });
  assert.deepEqual(select('campaignId', ''), { ...initial, campaignId: '' });
});

test('VirtualLab shares use the canonical page URL and preserve private indexing rules', () => {
  const { labMetadata } = load('lib/virtual-lab-metadata.ts');
  for (const slug of ['plans', 'sensor-node', 'research']) {
    const canonical = '/virtual-lab/' + slug;
    const robots = slug === 'research' ? { index: false, follow: false } : undefined;
    const page = labMetadata({ title: slug, description: 'Lab page', alternates: { canonical }, robots });
    assert.equal(page.openGraph.url, canonical);
    assert.equal(page.openGraph.title, slug);
    assert.equal(page.twitter.title, slug);
    assert.equal(page.twitter.description, page.description);
    assert.deepEqual(page.robots, robots);
  }
});

test('sitemap covers every public static lab page and excludes private research', () => {
  const root = path.resolve(__dirname, '..');
  const lab = path.join(root, 'app/virtual-lab');
  const urls = load('app/sitemap.ts').default().map(item => item.url);
  const sitemap = new Set(urls);
  assert.equal(sitemap.size, urls.length);
  assert.ok(sitemap.has('https://www.globalintentcompany.space/virtual-lab'));
  for (const entry of fs.readdirSync(lab)) {
    const file = path.join(lab, entry, 'page.tsx');
    if (!fs.existsSync(file) || entry.startsWith('[')) continue;
    const source = fs.readFileSync(file, 'utf8');
    assert.match(source, /labMetadata\(/);
    assert.doesNotMatch(source, /\| Global Intent Company/);
    assert.equal(sitemap.has('https://www.globalintentcompany.space/virtual-lab/' + entry), entry !== 'research', entry);
    if (entry === 'research') assert.match(source, /index: false, follow: false/);
  }
});

test('sitemap omits modification times without verified page-level dates', () => {
  for (const entry of load('app/sitemap.ts').default()) {
    assert.equal(entry.lastModified, undefined, entry.url);
  }
});

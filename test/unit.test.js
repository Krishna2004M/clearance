// Pure logic: schema conformance, slugs, keys, source dedupe, scoring, evidence, SSRF guard.
process.env.CLEARANCE_NO_DOTENV = '1';
process.env.SEED_PAGES = 'off'; // no live page reads in tests; seed tests pass a stub
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const { conform, conformGuide } = await import('../lib/conform.js');
const { guideSchema, researchSchema } = await import('../lib/schema.js');
const { slugify, findToolkit } = await import('../lib/catalog.js');
const { llmFromKey } = await import('../lib/llm.js');
const { sourceKey } = await import('../lib/agent.js');
const { inLibrary } = await import('../lib/store.js');
const { scoreGuide, enforceEvidence, confidenceFrom } = await import('../lib/score.js');
const { assertPublicUrl } = await import('../lib/tools.js');
const { toMarkdown } = await import('../lib/markdown.js');
const { config } = await import('../lib/env.js');

const library = fs.readdirSync(config.libraryDir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(config.libraryDir, f), 'utf8')));

test('every library guide already matches the guide schema', () => {
  for (const g of library) assert.deepEqual(conformGuide(guideSchema, g).issues, [], g.slug);
});

test('every library guide renders to Markdown and has a valid score', () => {
  for (const g of library) {
    assert.match(toMarkdown(g), /^# .+OAuth app setup/);
    assert.equal(scoreGuide(g).total, g.score.total, g.slug);
  }
});

test('hand-researched guides: built from a draft, no model, every quote found on its page, evidence intact', () => {
  const drafts = fs.readdirSync(path.join(config.libraryDir, '..', 'manual')).filter((f) => f.endsWith('.json'));
  assert.ok(drafts.length >= 3);
  for (const f of drafts) {
    const draft = JSON.parse(fs.readFileSync(path.join(config.libraryDir, '..', 'manual', f), 'utf8'));
    const g = library.find((x) => x.slug === draft.slug);
    assert.ok(g, `${draft.slug}: run scripts/manual-guide.js`);
    assert.equal(g.origin, 'manual');
    assert.match(g.slug, /^[a-z0-9-]+$/, `${g.slug}: slug must be URL-safe or the guide page 404s`);
    assert.equal(g.models.provider, 'none');
    assert.equal(g.cost_usd, 0);
    assert.equal(g.research.quotes.found, draft.facts.length, `${g.slug}: every quote matched the page the code read`);
    assert.ok(g.sources.every((s) => s.reachable === 'yes' && s.quote_check === 'passed'), `${g.slug}: every source resolves and backs a quote`);
    const ids = new Set([...g.sources.map((s) => s.id), ...g.probes.map((p) => p.id)]);
    const refs = JSON.stringify(g).match(/"refs":\[[^\]]*\]/g).flatMap((r) => JSON.parse(r.slice(7)));
    assert.ok(refs.every((r) => ids.has(r)), `${g.slug}: refs point at real sources and probes`);
    assert.equal(g.confidence.downgraded, 0, `${g.slug}: no evidence label had to be downgraded`);
    assert.ok(g.composio.in_catalog && !g.composio.managed, `${g.slug}: a BYO app in the Composio catalog`);
  }
});

test('conform repairs case, types and missing fields without crashing', () => {
  const raw = { app: { name: 'X' }, headline: 'h', factors: { production_review: { value: 'Required For Some Scopes' } }, phases: [{ name: 'p', steps: [{ title: 't', owner: 'Agent', effort_minutes: '30' }] }], scopes: 'none' };
  const { guide, missing, issues } = conformGuide(guideSchema, raw);
  assert.deepEqual(missing, []);
  assert.equal(guide.factors.production_review.value, 'required_for_some_scopes');
  assert.equal(guide.phases[0].steps[0].owner, 'agent');
  assert.equal(guide.phases[0].steps[0].effort_minutes, 30);
  assert.deepEqual(guide.scopes, []);
  assert.equal(guide.oauth.pkce, 'unknown'); // never "required" by default
  assert.equal(guide.factors.security_assessment.evidence.type, 'inferred'); // never "tested" by default
  assert.equal(guide.oauth.authorize_url, null);
  assert.ok(issues.length > 0);
});

test('conform flags guides that are not worth showing', () => {
  assert.deepEqual(conformGuide(guideSchema, 'not json').missing, ['app.name', 'headline', 'factors.production_review', 'phases']);
  assert.ok(conformGuide(guideSchema, { app: { name: 'X' }, headline: 'h', factors: { production_review: { value: 'none' } }, phases: [{ name: 'p', steps: [] }] }).missing.includes('phases'));
});

test('an unknown enum falls back to the cautious value', () => {
  const issues = [];
  const out = conform(guideSchema.properties.phases.items.properties.steps.items, { title: 't', owner: 'robot' }, 'step', issues);
  assert.equal(out.owner, 'you');
  assert.ok(issues.some((i) => i.includes('robot')));
});

test('research findings with missing facts conform to empty arrays', () => {
  const f = conform(researchSchema, { app_name: 'X', is_real_app: true });
  assert.deepEqual(f.facts, []);
  assert.equal(f.oauth_supported, 'unclear');
});

test('library guides are recognised, so only live guides get the not-saved note', () => {
  assert.equal(inLibrary('pipedrive'), true);
  assert.equal(inLibrary('notion'), true);
  assert.equal(inLibrary('acme-crm'), false);
  assert.equal(inLibrary('../secrets'), false);
});

test('slugify handles names, URLs and other scripts', () => {
  assert.equal(slugify('Google Calendar'), 'google-calendar');
  assert.equal(slugify('https://www.zoho.com/crm'), 'zoho');
  assert.equal(slugify('developers.pipedrive.com'), 'pipedrive');
  assert.equal(slugify('  Notion  '), 'notion');
  assert.equal(slugify('日本語'), 'app'); // the server treats this placeholder specially
  assert.equal(slugify('a'.repeat(200)).length, 48);
  assert.equal(findToolkit('pipedrive.com')?.slug, undefined);
  assert.equal(findToolkit('Pipedrive')?.slug, 'pipedrive');
});

test('llmFromKey picks the provider from the key prefix and trims paste noise', () => {
  assert.equal(llmFromKey('sk-ant-api03-abc')?.provider, 'anthropic');
  assert.equal(llmFromKey(' "sk-ant-api03-abc" ')?.apiKey, 'sk-ant-api03-abc');
  assert.equal(llmFromKey('sk-or-v1-abc')?.provider, 'openrouter');
  assert.equal(llmFromKey('sk-proj-abc')?.provider, 'openai');
  assert.equal(llmFromKey(''), null);
  assert.equal(llmFromKey(undefined), null);
});

test('sourceKey merges the same page reached different ways', () => {
  const a = sourceKey('https://pipedrive.readme.io/docs/oauth.md');
  assert.equal(a, sourceKey('https://pipedrive.readme.io/docs/oauth/'));
  assert.equal(a, sourceKey('https://pipedrive.readme.io/docs/oauth#section'));
  assert.equal(sourceKey('https://x.dev/a?utm_source=openai'), 'https://x.dev/a');
  assert.equal(sourceKey('not a url'), 'not a url');
});

test('scoring tiers and confidence rules', () => {
  const base = library.find((g) => g.slug === 'notion');
  const g = structuredClone(base);
  g.factors.production_review.value = 'required';
  g.factors.review_wait.max_days = 60;
  assert.ok(scoreGuide(g).total > scoreGuide(base).total);
  g.oauth_supported = 'no';
  assert.equal(scoreGuide(g).label, 'No OAuth');

  const stats = { tested: 10, sourced: 80, inferred: 2 };
  const sources = Array.from({ length: 5 }, () => ({ kind: 'official_docs' }));
  assert.equal(confidenceFrom(stats, sources, base).level, 'high');
  const inferredWait = structuredClone(base);
  inferredWait.factors.review_wait.evidence.type = 'inferred';
  assert.equal(confidenceFrom(stats, sources, inferredWait).level, 'medium');
  assert.equal(confidenceFrom({ tested: 0, sourced: 0, inferred: 0 }, [], base).level, 'low');
});

test('the evidence pass removes fake refs and downgrades labels', () => {
  const g = { a: { evidence: { type: 'tested', refs: ['P9', 'S1'] } }, b: { evidence: { type: 'sourced', refs: ['S7'] } } };
  const stats = enforceEvidence(g, new Set(['S1']), [{ id: 'P1', ok: false }]);
  assert.deepEqual(g.a.evidence, { type: 'sourced', refs: ['S1'] });
  assert.deepEqual(g.b.evidence, { type: 'inferred', refs: [] });
  assert.equal(stats.downgraded, 2);
});

test('fetch_page cannot reach private or local addresses', async () => {
  for (const u of ['http://localhost:3344', 'http://127.0.0.1/', 'http://169.254.169.254/latest/meta-data', 'file:///etc/passwd', 'http://10.0.0.1/']) {
    await assert.rejects(assertPublicUrl(u), undefined, u);
  }
});

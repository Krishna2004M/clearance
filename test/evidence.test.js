// Model-independent quality checks: pages the code reads before the model starts, quotes checked
// against the page text, and the answer-key comparison. Offline: stubs and a local mock only.
process.env.CLEARANCE_NO_DOTENV = '1';
process.env.SEED_PAGES = 'off'; // no live page reads; these tests pass a stub
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { startMockAnthropic, text, fetchCall, search, SEED, QUOTED } from './helpers/mock-anthropic.js';

const GUIDE = JSON.parse(fs.readFileSync(new URL('./fixtures/guide.json', import.meta.url)));
const { quoteFound, checkQuotes, markSources, fetchUnread } = await import('../lib/evidence.js');
const { seedPages, domainFor, registrable, seedBlock } = await import('../lib/seed.js');
const { compareGuides } = await import('../lib/eval.js');

test('quoteFound: exact after normalising, tolerant of a dropped word, not of a paraphrase', () => {
  const page = 'Unverified apps are limited to 100 users. After verification, the cap is removed!';
  assert.ok(quoteFound('"unverified apps are limited to 100 users"', page));
  assert.ok(quoteFound('Unverified apps are limited to 100 users after verification the cap is removed', page));
  assert.ok(quoteFound('unverified apps limited to 100 users after verification the cap is removed', page)); // dropped "are"
  assert.ok(!quoteFound('Apps without verification can only have a hundred users', page));
  assert.ok(!quoteFound('', page));
  assert.ok(!quoteFound('limited to 500 users', page));
});

test('checkQuotes marks every fact, and a read page whose quotes all fail stops counting as a source', () => {
  const f = structuredClone(QUOTED);
  const pages = new Map([['https://docs.acme.invalid/apps', SEED.text]]);
  const s = checkQuotes(f, pages);
  assert.deepEqual(f.facts.map((x) => x.quote_check), ['found', 'not_found', 'page_not_read', 'no_quote']);
  assert.deepEqual(s, { checked: 2, found: 1, not_found: 1, page_not_read: 1, no_quote: 1 });
  const only = { facts: [f.facts[1]] };
  const [src] = markSources([{ url: 'https://docs.acme.invalid/apps' }], only);
  assert.equal(src.quote_check, 'failed');
  const [ok] = markSources([{ url: 'https://docs.acme.invalid/apps' }], f);
  assert.equal(ok.quote_check, 'passed');
});

test('fetchUnread: pages cited only from search results are fetched so their quotes get checked', async () => {
  const f = structuredClone(QUOTED);
  const fetched = [];
  const pages = await fetchUnread(f, new Map([['https://docs.acme.invalid/apps', SEED.text]]), async (u) => (fetched.push(u), { ok: true, text: 'Scopes are granular per resource and listed below.' }));
  assert.deepEqual(fetched, ['https://docs.acme.invalid/scopes'], 'only unread pages with a quote, once each');
  checkQuotes(f, pages);
  assert.equal(f.facts[2].quote_check, 'found');
});

test('domain guesses: from a URL, a catalog app, or a plain name', () => {
  assert.equal(registrable('developers.google.com'), 'google.com');
  assert.equal(registrable('app.xero.co.uk'), 'xero.co.uk');
  const zoho = domainFor('https://www.zoho.com/crm');
  assert.equal(zoho.domain, 'zoho.com');
  assert.equal(zoho.guessed, false);
  assert.ok(zoho.extra.includes('https://www.zoho.com/crm/developer/'), 'a product path is searched for its developer docs');
  assert.equal(domainFor('https://calendly.com').extra.length, 0);
  const notion = domainFor('Notion');
  assert.equal(notion.domain, 'notion.com');
  assert.equal(notion.guessed, true);
  assert.equal(domainFor('Notion (public integration)').domain, 'notion.com', 'words in brackets are ignored');
  const zohoCrm = domainFor('Zoho CRM');
  assert.ok([zohoCrm.domain, ...zohoCrm.alts].includes('zoho.com'), 'the first word is tried too');
  assert.equal(domainFor('???'), null);
});

test('seedPages: reads the developer home, follows OAuth links on the same domain only, never throws', async () => {
  const read = async (url) => {
    if (url === 'https://developers.notion.com/') return { url, title: 'Notion developers', text: 'Build with OAuth. Get a client ID.', links: ['https://developers.notion.com/docs/authorization', 'https://evil.example/oauth', 'https://developers.notion.com/blog/news'] };
    if (url === 'https://developers.notion.com/docs/authorization') return { url, title: 'Authorization', text: 'OAuth: public integrations use OAuth 2.0. Set the redirect URI and client secret.', links: [] };
    if (url.includes('evil')) throw new Error('must not read off-domain links');
    return null;
  };
  const events = [];
  const pages = await seedPages('Notion', { read, library: false, emit: (e) => events.push(e) });
  assert.deepEqual(pages.map((p) => p.url), ['https://developers.notion.com/docs/authorization', 'https://developers.notion.com/']);
  assert.ok(events.some((e) => e.type === 'read' && e.via === 'seed'));
  assert.deepEqual(await seedPages('Notion', { read: async () => { throw new Error('down'); }, library: false }), []);
  const t = Date.now();
  assert.deepEqual(await seedPages('Notion', { read: () => new Promise(() => {}), library: false, timeLimitMs: 50 }), []);
  assert.ok(Date.now() - t < 1000, 'a hanging site cannot stall the run');
});

test('seedPages: a library app starts from its checked official sources (unless the eval turns that off)', async () => {
  const read = async (url) => ({ url, title: '', text: 'OAuth client ID, redirect URI and scopes.', links: [] });
  const withLib = await seedPages('Gmail', { read, library: true });
  assert.ok(withLib.length > 0 && withLib.every((p) => /google\.com/.test(p.url)));
  const reads = [];
  await seedPages('Gmail', { read: async (u) => (reads.push(u), null), library: false });
  assert.ok(!reads.some((u) => u.includes('developers.google.com/identity')), 'no library sources when library seeds are off');
  assert.match(seedBlock([SEED]), /already read these pages[\s\S]*docs\.acme\.invalid\/apps[\s\S]*10 business days/);
});

test('compareGuides: a guide agrees 100% with itself, and differences are listed', () => {
  const gmail = JSON.parse(fs.readFileSync(new URL('../data/guides/gmail.json', import.meta.url)));
  const outlook = JSON.parse(fs.readFileSync(new URL('../data/guides/outlook.json', import.meta.url)));
  const same = compareGuides(gmail, gmail);
  assert.equal(same.agreement_pct, 100);
  assert.equal(same.level_off_by, 0);
  const diff = compareGuides(gmail, outlook);
  assert.ok(diff.agreement_pct < 100);
  assert.ok(diff.rows.some((r) => !r.match && r.check === 'Difficulty level'));
});

// Full Claude run: the seeded page reaches Opus, quotes are checked, and an unconfirmed fact
// reaches the writer without its source link.
let mock;
let respond = () => null;
before(async () => {
  mock = await startMockAnthropic((body, n) => respond(body, n));
  process.env.ANTHROPIC_BASE_URL = mock.url;
});
after(() => mock.close());

test('a Claude (Opus 5.5) run starts from the seeded pages and checks every quote', async () => {
  const { generateGuide } = await import('../lib/agent.js');
  const isWriter = (b) => /senior developer-experience writer/.test(b.system || '');
  respond = (body) => {
    if (isWriter(body)) return { content: [text(GUIDE)] };
    const turns = body.messages.filter((m) => m.role === 'assistant').length;
    return turns === 0 ? { content: [...search('s1', 'q'), ...search('s2', 'q2'), fetchCall('f1', 'https://docs.acme.invalid/scopes')], stop_reason: 'tool_use' } : { content: [text(QUOTED)] };
  };
  const events = [];
  const doc = await generateGuide('Acme CRM', (e) => events.push(e), { llm: { provider: 'anthropic', apiKey: 'sk-ant-test-0000000000000000' }, seed: async () => [SEED] });
  const first = mock.requests.find((r) => !isWriter(r.body)).body;
  assert.equal(first.model, 'claude-opus-5-5');
  assert.match(first.messages[0].content, /already read these pages[\s\S]*10 business days/);
  assert.equal(doc.models.research, 'claude-opus-5-5');
  assert.equal(doc.research.seeded_pages, 1);
  assert.equal(doc.research.pages_read, 2);
  assert.deepEqual(doc.research.quotes, { checked: 2, found: 1, not_found: 1, page_not_read: 1, no_quote: 1 });
  assert.ok(events.some((e) => e.type === 'note' && /Checked 2 quotes.*1 found word for word.*1 not found/.test(e.message)));
  const payload = JSON.parse(mock.requests.find((r) => isWriter(r.body)).body.messages[0].content);
  const bad = payload.findings.facts.find((f) => f.quote_check === 'not_found');
  assert.equal(bad.source, null, 'an unconfirmed fact loses its source link');
  assert.ok(payload.findings.facts.find((f) => f.quote_check === 'found').source);
  assert.equal(doc.sources.find((s) => s.url === 'https://docs.acme.invalid/apps').quote_check, 'passed');
});

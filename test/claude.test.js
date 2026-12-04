// The Claude research and writer paths against a local mock API: no real key, no cost.
process.env.CLEARANCE_NO_DOTENV = '1';
process.env.SEED_PAGES = 'off'; // no live page reads in tests; seed tests pass a stub
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { startMockAnthropic, text, search, fetchCall, FINDINGS } from './helpers/mock-anthropic.js';

const GUIDE = JSON.parse(fs.readFileSync(new URL('./fixtures/guide.json', import.meta.url)));
let mock;
let respond = () => null;
before(async () => {
  mock = await startMockAnthropic((body, n) => respond(body, n));
  process.env.ANTHROPIC_BASE_URL = mock.url;
});
after(() => mock.close());

const { claudeResearch, claudeWrite } = await import('../lib/claude.js');
const { generateGuide } = await import('../lib/agent.js');
const { researchSchema, guideSchema } = await import('../lib/schema.js');
const llm = { provider: 'anthropic', apiKey: 'sk-ant-test-0000000000000000' };
const opts = { systemPrompt: 'research', schema: researchSchema, maxTurns: 6, maxFetches: 4, minFetches: 1, minSearches: 1, maxSearches: 3 };
const isWriter = (body) => /senior developer-experience writer/.test(body.system || '');

test('the mock is the only API this file talks to', () => {
  assert.match(process.env.ANTHROPIC_BASE_URL, /^http:\/\/127\.0\.0\.1:/);
});

test('research: searches, reads a page, nudges once, returns findings', async () => {
  const events = [];
  respond = (body, n) => {
    if (n === mock.requests.length - 1 && body.messages.length === 1) return { content: [text('{}')] }; // answered from memory → nudged
    const turns = body.messages.filter((m) => m.role === 'assistant').length;
    if (turns === 1) return { content: [...search('srv_1', 'acme oauth review'), fetchCall('tu_1', 'https://docs.acme.invalid/apps')], stop_reason: 'tool_use' };
    return { content: [text(FINDINGS)] };
  };
  const cost = { usd: 0, llm };
  const r = await claudeResearch('Acme CRM', (e) => events.push(e), cost, opts);
  assert.equal(r.findings.app_name, 'Acme CRM');
  assert.equal(r.stats.searches, 1);
  assert.equal(r.stats.fetches, 1);
  assert.ok(events.some((e) => e.type === 'read_done' && e.ok === false)); // .invalid host fails safely
  assert.ok(cost.usd > 0);
  const last = mock.requests.at(-1).body;
  assert.deepEqual(last.tools.map((t) => t.name), ['web_search', 'fetch_page']); // fixed prefix
  assert.match(mock.requests.at(-1).headers['anthropic-beta'] || '', /server-side-fallback-2026-07-01/);
  assert.equal(last.fallbacks, 'default');
  assert.equal(last.thinking, undefined); // Opus 5.5: thinking is adaptive by default, budget_tokens would 400
});

test('research: a resumed pause_turn does not double-count a search', async () => {
  let call = 0;
  respond = (body) => {
    call++;
    if (call === 1) return { content: [...search('srv_9', 'q')], stop_reason: 'pause_turn' };
    if (call === 2) return { content: [fetchCall('tu_9', 'https://docs.acme.invalid/x')], stop_reason: 'tool_use' };
    return { content: [text(FINDINGS)] };
  };
  const r = await claudeResearch('Acme', () => {}, { usd: 0, llm }, opts);
  assert.equal(r.stats.searches, 1);
});

test('research: a bad tool URL and the fetch budget are reported to the model, not thrown', async () => {
  let call = 0;
  respond = (body) => {
    call++;
    if (call === 1) return { content: [...search('s1', 'q'), fetchCall('a', 'file:///etc/passwd'), fetchCall('b', 'https://a.invalid'), fetchCall('c', 'https://b.invalid')], stop_reason: 'tool_use' };
    return { content: [text(FINDINGS)] };
  };
  const r = await claudeResearch('Acme', () => {}, { usd: 0, llm }, { ...opts, maxFetches: 1 });
  const results = mock.requests.at(-1).body.messages.at(-1).content;
  assert.ok(results.some((b) => b.is_error && /absolute http/.test(b.content)));
  assert.ok(results.some((b) => /budget exhausted/.test(b.content || '')));
  assert.equal(r.stats.fetches, 1);
});

test('research: prose instead of JSON is retried, then gives up cleanly', async () => {
  respond = () => ({ content: [text('Here is what I found about Acme...')] });
  await assert.rejects(claudeResearch('Acme', () => {}, { usd: 0, llm }, { ...opts, minFetches: 0, minSearches: 0, maxTurns: 2 }), /malformed output|did not finish/);
});

test('errors: bad key, no credits, refusal and rate limits give clear messages', async () => {
  const w = (r) => {
    respond = () => r;
    return claudeWrite({ x: 1 }, { usd: 0, llm }, { systemPrompt: 's', schema: guideSchema });
  };
  await assert.rejects(w({ status: 401, errorType: 'authentication_error' }), (e) => e.fatal && /rejected the API key/.test(e.message));
  await assert.rejects(w({ status: 402, errorType: 'billing_error' }), (e) => e.fatal && /out of credits/.test(e.message));
  await assert.rejects(w({ content: [text('')], stop_reason: 'refusal', stop_details: { category: 'cyber' } }), (e) => e.fatal && /declined/.test(e.message));
  await assert.rejects(w({ status: 429, errorType: 'rate_limit_error' }), /rate limit/);
  await assert.rejects(w({ content: [text('{"app":')], stop_reason: 'max_tokens' }), /cut off/);
});

test('writer: invalid JSON first, then a good guide on the retry', async () => {
  let writes = 0;
  respond = (body) => {
    if (!isWriter(body)) {
      const turns = body.messages.filter((m) => m.role === 'assistant').length;
      return turns === 0 ? { content: [...search('s', 'q'), ...search('s2', 'q2'), fetchCall('f1', 'https://docs.acme.invalid/a'), fetchCall('f2', 'https://docs.acme.invalid/b'), fetchCall('f3', 'https://docs.acme.invalid/c')], stop_reason: 'tool_use' } : { content: [text(FINDINGS)] };
    }
    writes++;
    return writes === 1 ? { content: [text('Sorry, here is the guide: {"app": {"name": ')] } : { content: [text(GUIDE)] };
  };
  const doc = await generateGuide('Acme CRM', () => {}, { llm });
  assert.equal(writes, 2);
  assert.equal(doc.app.name, 'Acme CRM');
  assert.equal(doc.slug, 'acme-crm');
  assert.equal(doc.sources.length, 1); // apps and apps.md are one page
  assert.ok(doc.sources.every((s) => s.reachable === 'unreachable'));
  assert.ok(['low', 'medium', 'high'].includes(doc.confidence.level));
  // every claim that cited a now-unreachable source was downgraded
  assert.equal(doc.confidence.sourced, 0);
});

test('writer: an incomplete guide twice is a clean error', async () => {
  respond = (body) => {
    if (!isWriter(body)) {
      const turns = body.messages.filter((m) => m.role === 'assistant').length;
      return turns === 0 ? { content: [...search('s', 'q'), ...search('s2', 'q2'), fetchCall('f1', 'https://a.invalid'), fetchCall('f2', 'https://b.invalid'), fetchCall('f3', 'https://c.invalid')], stop_reason: 'tool_use' } : { content: [text(FINDINGS)] };
    }
    return { content: [text({ app: { name: 'Acme' }, phases: [] })] };
  };
  await assert.rejects(generateGuide('Acme CRM', () => {}, { llm }), /incomplete guide \(missing headline, factors.production_review, phases\)/);
});

test('writer: missing factors are defaulted, marked inferred and listed as uncertain', async () => {
  const partial = structuredClone(GUIDE);
  delete partial.factors.security_assessment;
  delete partial.oauth;
  respond = (body) => {
    if (!isWriter(body)) {
      const turns = body.messages.filter((m) => m.role === 'assistant').length;
      return turns === 0 ? { content: [...search('s', 'q'), ...search('s2', 'q2'), fetchCall('f1', 'https://a.invalid'), fetchCall('f2', 'https://b.invalid'), fetchCall('f3', 'https://c.invalid')], stop_reason: 'tool_use' } : { content: [text(FINDINGS)] };
    }
    return { content: [text(partial)] };
  };
  const doc = await generateGuide('Acme CRM', () => {}, { llm });
  assert.equal(doc.factors.security_assessment.value, 'none');
  assert.equal(doc.factors.security_assessment.evidence.type, 'inferred');
  assert.equal(doc.oauth.pkce, 'unknown');
  assert.ok(doc.uncertainties.some((u) => u.includes('security assessment')));
});

test('a product the agent cannot identify stops before writing', async () => {
  respond = (body) => {
    assert.ok(!isWriter(body), 'writer must not run');
    const turns = body.messages.filter((m) => m.role === 'assistant').length;
    return turns === 0 ? { content: [...search('s', 'q'), ...search('s2', 'q2'), fetchCall('f1', 'https://a.invalid'), fetchCall('f2', 'https://b.invalid'), fetchCall('f3', 'https://c.invalid')], stop_reason: 'tool_use' } : { content: [text({ ...FINDINGS, is_real_app: false, facts: [] })] };
  };
  await assert.rejects(generateGuide('asdfghjkl', () => {}, { llm }), /Couldn't identify "asdfghjkl"/);
});

test('both stages run on Opus 5.5, and the writer reports live progress', async () => {
  const events = [];
  const models = [];
  respond = (body) => {
    models.push([isWriter(body) ? 'writer' : 'research', body.model]);
    if (isWriter(body)) return { content: [text(GUIDE)] };
    const turns = body.messages.filter((m) => m.role === 'assistant').length;
    return turns === 0 ? { content: [...search('s', 'q'), ...search('s2', 'q2'), fetchCall('f1', 'https://docs.acme.invalid/a'), fetchCall('f2', 'https://docs.acme.invalid/b'), fetchCall('f3', 'https://docs.acme.invalid/c')], stop_reason: 'tool_use' } : { content: [text(FINDINGS)] };
  };
  const doc = await generateGuide('Acme CRM', (e) => events.push(e), { llm });
  assert.ok(models.filter(([s]) => s === 'research').every(([, m]) => m === 'claude-opus-5-5'));
  assert.deepEqual(models.filter(([s]) => s === 'writer').map(([, m]) => m), ['claude-opus-5-5']);
  assert.equal(doc.models.research, 'claude-opus-5-5');
  assert.equal(doc.models.writer, 'claude-opus-5-5');
  assert.ok(events.some((e) => e.type === 'progress' && e.words > 0), 'the writer reports drafting progress');
});

test('cost cap: once research spending passes the cap, the agent stops reading and answers', async () => {
  const events = [];
  let call = 0;
  respond = () => {
    call++;
    // The second turn reports a lot of tokens, so the run crosses the cap there.
    if (call === 1) return { content: [fetchCall('f1', 'https://docs.acme.invalid/a')], stop_reason: 'tool_use' };
    if (call === 2) return { content: [fetchCall('f2', 'https://docs.acme.invalid/b')], stop_reason: 'tool_use', usage: { input_tokens: 400_000 } };
    return { content: [text(FINDINGS)] };
  };
  const r = await claudeResearch('Acme', (e) => events.push(e), { usd: 0, llm }, { ...opts, maxFetches: 6, minSearches: 0 });
  assert.equal(r.stats.fetches, 1, 'the second read was refused by the cap');
  assert.ok(events.some((e) => e.type === 'note' && /spending cap/.test(e.message)));
  const toolResult = mock.requests.at(-1).body.messages.at(-1).content.find((c) => c.type === 'tool_result');
  assert.match(toolResult.content, /budget exhausted/);
});

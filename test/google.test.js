// Google (Gemini) keys: chat through the OpenAI-compatible endpoint and Google Search through the
// Interactions API, both against a local stand-in. No real key, no cost.
process.env.CLEARANCE_NO_DOTENV = '1';
process.env.SEED_PAGES = 'off'; // no live page reads in tests; seed tests pass a stub
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { FINDINGS, SEED, QUOTED } from './helpers/mock-anthropic.js';

const GUIDE = JSON.parse(fs.readFileSync(new URL('./fixtures/guide.json', import.meta.url)));
const { llmFromKey, chat } = await import('../lib/llm.js');
const { generateGuide } = await import('../lib/agent.js');

let server, base;
const requests = [];
let reply = null; // override for error tests
let findings = FINDINGS;
const toolCall = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const message = (m) => ({ choices: [{ message: { role: 'assistant', ...m } }], usage: { prompt_tokens: 10, completion_tokens: 10 } });

before(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      requests.push({ url: req.url, headers: req.headers, body });
      const send = (status, obj) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(obj));
      if (reply) return send(...reply);
      if (req.url.endsWith('/interactions')) {
        return send(200, { steps: [{ type: 'google_search_call', arguments: { queries: ['acme oauth'] } }, { type: 'model_output', content: [{ type: 'text', text: 'Acme developer docs', annotations: [{ type: 'url_citation', url: 'https://docs.acme.invalid/oauth', title: 'acme.invalid' }] }] }] });
      }
      const system = body.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
      if (/senior developer-experience writer/.test(system)) return send(200, message({ content: JSON.stringify(GUIDE) }));
      const turns = body.messages.filter((m) => m.role === 'assistant').length;
      if (turns === 0) return send(200, message({ content: null, tool_calls: [toolCall('c1', 'web_search', { query: 'acme oauth' })] }));
      if (turns === 1) return send(200, message({ content: null, tool_calls: ['a', 'b', 'c'].map((p, i) => toolCall(`f${i}`, 'fetch_page', { url: `https://docs.acme.invalid/${p}` })) }));
      return send(200, message({ content: JSON.stringify(findings) }));
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const KEY = 'AIzaSyTEST-not-a-real-key-000000000000';
const llm = () => ({ ...llmFromKey(KEY), baseUrl: base, searchUrl: `${base}/interactions` });

test('a Google AI Studio key is recognised as Gemini', () => {
  const g = llmFromKey(KEY);
  assert.equal(g.provider, 'google');
  assert.equal(g.baseUrl, 'https://generativelanguage.googleapis.com/v1beta/openai');
  assert.equal(g.searchUrl, 'https://generativelanguage.googleapis.com/v1beta/interactions');
});

test('a full run on a Google key: Gemini researches with Google Search and writes the guide', async () => {
  requests.length = 0;
  reply = null;
  const events = [];
  const doc = await generateGuide('Acme CRM', (e) => events.push(e), { llm: llm() });
  assert.equal(doc.app.name, 'Acme CRM');
  assert.equal(doc.models.provider, 'google');
  assert.equal(doc.models.research, 'gemini-flash-latest');
  assert.equal(doc.models.web_search, 'Google Search grounding');
  // Google Search through the Interactions API with the key in its own header.
  const search = requests.find((r) => r.url.endsWith('/interactions'));
  assert.equal(search.headers['x-goog-api-key'], KEY);
  assert.deepEqual(search.body.tools, [{ type: 'google_search' }]);
  assert.ok(events.some((e) => e.type === 'search' && e.query === 'acme oauth'));
  // Chat calls: bearer key, Gemini model, no OpenAI-only fields, schema in the prompt.
  const chats = requests.filter((r) => r.url.endsWith('/chat/completions'));
  assert.ok(chats.length >= 4);
  for (const c of chats) {
    assert.equal(c.headers.authorization, `Bearer ${KEY}`);
    assert.match(c.body.model, /^gemini/);
    assert.equal(c.body.response_format, undefined);
    assert.equal(c.body.plugins, undefined);
    for (const t of c.body.tools || []) assert.equal(t.function.strict, undefined);
  }
  const writer = chats.at(-1).body;
  assert.ok(writer.messages.some((m) => m.role === 'system' && /matching this JSON schema/.test(m.content)));
  assert.equal(writer.reasoning_effort, 'medium');
});

test('a Google key gets the same seeded pages and quote checks as Claude', async () => {
  requests.length = 0;
  reply = null;
  findings = QUOTED;
  try {
    const doc = await generateGuide('Acme CRM', () => {}, { llm: llm(), seed: async () => [SEED] });
    const first = requests.find((r) => r.url.endsWith('/chat/completions')).body;
    assert.match(first.messages.find((m) => m.role === 'user').content, /already read these pages[\s\S]*10 business days/);
    assert.equal(doc.models.provider, 'google');
    assert.equal(doc.research.seeded_pages, 1);
    assert.equal(doc.research.quotes.found, 1);
    assert.equal(doc.research.quotes.not_found, 1);
    const writer = requests.filter((r) => r.url.endsWith('/chat/completions')).at(-1).body;
    const payload = JSON.parse(writer.messages.find((m) => m.role === 'user').content);
    assert.equal(payload.findings.facts.find((f) => f.quote_check === 'not_found').source, null);
  } finally {
    findings = FINDINGS;
  }
});

test('Google errors: a bad key and a used-up quota are clear and flagged as key problems', async () => {
  const g = { ...llm() };
  reply = [400, [{ error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' } }]];
  await assert.rejects(chat({ model: 'x', messages: [] }, { llm: g }), (e) => e.fatal && e.keyProblem === 'auth' && /Google Gemini rejected the API key/.test(e.message));
  reply = [429, { error: { code: 429, message: 'You exceeded your current quota, please check your plan and billing details.', status: 'RESOURCE_EXHAUSTED' } }];
  await assert.rejects(chat({ model: 'x', messages: [] }, { llm: g }), (e) => e.fatal && e.keyProblem === 'credits' && /Gemini quota/.test(e.message));
  reply = null;
});

// End to end through the HTTP handler: validation, spend limits, persistence in KV,
// re-runs, concurrent requests and non-Latin input. Claude and KV are local mocks.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { startMockAnthropic, text, search, fetchCall, FINDINGS } from './helpers/mock-anthropic.js';

const GUIDE = JSON.parse(fs.readFileSync(new URL('./fixtures/guide.json', import.meta.url)));

// Minimal Upstash-compatible REST server (the commands lib/store.js uses).
function startMockKv() {
  const data = new Map();
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      if (req.headers.authorization !== 'Bearer kv-test-token') return res.writeHead(401).end('{"error":"unauthorized"}');
      const [cmd, ...a] = JSON.parse(raw);
      let result = null;
      if (cmd === 'GET') result = data.get(a[0]) ?? null;
      else if (cmd === 'SET') (data.set(a[0], a[1]), (result = 'OK'));
      else if (cmd === 'SADD') {
        const s = data.get(a[0]) || new Set();
        a.slice(1).forEach((m) => s.add(m));
        data.set(a[0], s);
        result = 1;
      } else if (cmd === 'SMEMBERS') result = [...(data.get(a[0]) || [])];
      else if (cmd === 'MGET') result = a.map((k) => data.get(k) ?? null);
      else if (cmd === 'INCR') (data.set(a[0], (Number(data.get(a[0])) || 0) + 1), (result = data.get(a[0])));
      else if (cmd === 'EXPIRE') result = 1;
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result }));
    });
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok({ data, url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() })));
}

let claude, kv, app, base;
let writerCalls = 0;
// Which key the mock should fail: 'server-credits' (demo key out of credits) or 'visitor-auth' (visitor's key rejected).
let keyFault = null;
const SERVER_KEY = 'sk-ant-server-test-000000000000';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clearance-test-'));

before(async () => {
  claude = await startMockAnthropic((body, n, headers) => {
    const sentKey = headers['x-api-key'] || String(headers.authorization || '').replace(/^Bearer /, '');
    const onServerKey = sentKey === SERVER_KEY;
    if (keyFault === 'server-credits' && onServerKey) return { status: 400, errorType: 'invalid_request_error', error: 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.' };
    if (keyFault === 'visitor-auth' && !onServerKey) return { status: 401, errorType: 'authentication_error', error: 'invalid x-api-key' };
    if (/senior developer-experience writer/.test(body.system || '')) {
      writerCalls++;
      return { content: [text(GUIDE)] };
    }
    const turns = body.messages.filter((m) => m.role === 'assistant').length;
    if (turns === 0) return { content: [...search('s1', 'q'), ...search('s2', 'q2'), fetchCall('f1', 'https://docs.acme.invalid/a'), fetchCall('f2', 'https://docs.acme.invalid/b'), fetchCall('f3', 'https://docs.acme.invalid/c')], stop_reason: 'tool_use' };
    return { content: [text(FINDINGS)] };
  });
  kv = await startMockKv();
  Object.assign(process.env, {
    CLEARANCE_NO_DOTENV: '1',
    SEED_PAGES: 'off',
    ANTHROPIC_API_KEY: SERVER_KEY,
    ANTHROPIC_BASE_URL: claude.url,
    GENERATED_DIR: tmp,
    KV_REST_API_URL: kv.url,
    KV_REST_API_TOKEN: 'kv-test-token',
    SERVER_RUNS_PER_IP_HOUR: '2',
    SERVER_RUNS_PER_DAY: '9',
    MAX_CONCURRENT: '5',
  });
  const { handler } = await import('../server.js');
  app = http.createServer(handler);
  await new Promise((ok) => app.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${app.address().port}`;
});
after(() => {
  app.close();
  kv.close();
  claude.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

// POST /api/generate and collect the stream's events (or the JSON error).
async function generate(body, ip = '203.0.113.1') {
  const res = await fetch(`${base}/api/generate`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': ip }, body: JSON.stringify(body) });
  if (!(res.headers.get('content-type') || '').includes('event-stream')) return { status: res.status, json: await res.json() };
  const raw = await res.text();
  const events = raw.split('\n\n').filter((c) => c.startsWith('data: ')).map((c) => JSON.parse(c.slice(6)));
  return { status: res.status, events, last: events.at(-1) };
}

test('config reports the server key and persistent storage', async () => {
  const c = await (await fetch(`${base}/api/config`)).json();
  assert.deepEqual(c, { server_key: true, provider: 'anthropic', server_runs_per_ip_hour: 2, server_key_ok: true, persistent: true });
});

test('input validation: empty app, junk key', async () => {
  assert.equal((await generate({ app: '   ' })).status, 400);
  const junk = await generate({ app: 'Acme', key: 'my password 123' });
  assert.equal(junk.status, 400);
  assert.match(junk.json.error, /doesn't look like an API key/);
});

test('a run streams every stage, saves to KV and is served from it', async () => {
  const r = await generate({ app: 'Acme CRM' }, '203.0.113.10');
  assert.equal(r.last.type, 'done', JSON.stringify(r.last));
  assert.deepEqual([...new Set(r.events.filter((e) => e.type === 'stage').map((e) => e.stage))], ['research', 'probe', 'write', 'score']);
  assert.ok(kv.data.get('clearance:guide:acme-crm'), 'saved in KV');
  const g = await (await fetch(`${base}/api/guides/acme-crm`)).json();
  assert.equal(g.origin, 'generated');
  const md = await (await fetch(`${base}/api/guides/acme-crm.md`)).text();
  assert.match(md, /^# Acme CRM: OAuth app setup/);
  const list = await (await fetch(`${base}/api/guides`)).json();
  assert.ok(list.guides.some((x) => x.slug === 'acme-crm' && x.origin === 'generated'));
  assert.ok(list.guides.some((x) => x.slug === 'notion'), 'library still listed');
});

test('asking again without force returns the existing guide at no cost', async () => {
  const before = writerCalls;
  const r = await generate({ app: 'acme crm' }, '203.0.113.11');
  assert.deepEqual(r.last, { type: 'exists', slug: 'acme-crm' });
  assert.equal(writerCalls, before);
});

test('re-running a guide keeps its slug', async () => {
  const r = await generate({ app: 'Notion workspace', slug: 'notion', force: true }, '203.0.113.12');
  assert.equal(r.last.type, 'done');
  assert.equal(r.last.slug, 'notion');
  // a slug that doesn't exist is ignored rather than trusted
  const r2 = await generate({ app: 'Acme CRM', slug: '../../etc', force: true }, '203.0.113.13');
  assert.equal(r2.last.slug, 'acme-crm');
});

test('a name in another script gets a real slug from the product found', async () => {
  const r = await generate({ app: 'アクメ' }, '203.0.113.14');
  assert.equal(r.last.type, 'done');
  assert.equal(r.last.slug, 'acme-crm');
});

test('two people generating the same new app share one run', async () => {
  const before = writerCalls;
  const [a, b] = await Promise.all([generate({ app: 'Zeta Books', force: true }, '203.0.113.20'), generate({ app: 'Zeta Books', force: true }, '203.0.113.21')]);
  assert.equal(a.last.type, 'done');
  assert.equal(b.last.type, 'done');
  assert.equal(writerCalls - before, 1);
});

test('the per-visitor hourly limit applies to the server key only', async () => {
  const ip = '198.51.100.7';
  assert.equal((await generate({ app: 'Alpha One', force: true }, ip)).last.type, 'done');
  assert.equal((await generate({ app: 'Alpha Two', force: true }, ip)).last.type, 'done');
  const third = await generate({ app: 'Alpha Three', force: true }, ip);
  assert.match(third.last.message, /free runs for the hour/);
  assert.equal(third.last.need_key, true, 'the page should ask for the visitor key');
  // the same visitor with their own key is not blocked by the server-key limit
  const own = await generate({ app: 'Alpha Three', force: true, key: 'sk-ant-visitor-0000000000000000' }, ip);
  assert.equal(own.last.type, 'done');
});

test('the daily cap stops server-key runs across all visitors', async () => {
  let blocked = null;
  for (let i = 0; i < 8 && !blocked; i++) {
    const r = await generate({ app: `Daily ${i}`, force: true }, `192.0.2.${i + 1}`);
    if (r.last.type === 'error') blocked = r.last.message;
  }
  assert.match(blocked || '', /Today's free demo runs are used up/);
});

test('unknown routes and guides return 404s, not crashes', async () => {
  assert.equal((await fetch(`${base}/api/guides/nope`)).status, 404);
  assert.equal((await fetch(`${base}/api/guides/..%2F..%2Fetc`)).status, 404);
  assert.equal((await fetch(`${base}/api/whatever`)).status, 404);
  assert.equal((await fetch(`${base}/guide/anything`)).status, 200); // SPA route
});

test('when the demo key runs out of credits, the page is told to ask for the visitor key', async () => {
  for (const k of [...kv.data.keys()]) if (k.includes(':count:')) kv.data.delete(k); // fresh spend counters
  keyFault = 'server-credits';
  try {
    // 1. A run on the demo key fails with a clear "use your own key" message.
    const r = await generate({ app: 'Credit Check', force: true }, '198.51.100.1');
    assert.equal(r.last.type, 'error');
    assert.equal(r.last.need_key, true);
    assert.match(r.last.message, /out of credits.*Add your own/);
    // 2. The demo key is parked: config says so, and keyless runs are refused before any model call.
    assert.equal((await (await fetch(`${base}/api/config`)).json()).server_key_ok, false);
    const calls = claude.requests.length;
    const again = await generate({ app: 'Credit Check Two', force: true }, '198.51.100.2');
    assert.equal(again.last.need_key, true);
    assert.equal(claude.requests.length, calls, 'no model call on a parked key');
    // 3. The visitor's own key still runs the agent.
    const own = await generate({ app: 'Credit Check Two', force: true, key: 'sk-ant-visitor-0000000000000000' }, '198.51.100.2');
    assert.equal(own.last.type, 'done');
  } finally {
    keyFault = null;
  }
});

test("a visitor key that the provider rejects is reported as the visitor's key problem", async () => {
  keyFault = 'visitor-auth';
  try {
    const r = await generate({ app: 'Bad Visitor Key', force: true, key: 'sk-ant-visitor-bad-000000000000' }, '198.51.100.3');
    assert.equal(r.last.type, 'error');
    assert.equal(r.last.key_error, true);
    assert.equal(r.last.need_key, undefined);
    assert.match(r.last.message, /Your API key didn't work: Anthropic rejected the API key/);
  } finally {
    keyFault = null;
  }
});

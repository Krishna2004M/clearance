// Degraded paths: KV down (fall back to disk and in-memory counters) and the
// OpenAI/OpenRouter client's error handling, both against local stand-ins.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clearance-fallback-'));
Object.assign(process.env, { CLEARANCE_NO_DOTENV: '1', SEED_PAGES: 'off', GENERATED_DIR: tmp, KV_REST_API_URL: 'http://127.0.0.1:9', KV_REST_API_TOKEN: 'x' });
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const store = await import('../lib/store.js');
const { chat } = await import('../lib/llm.js');

test('KV unreachable: guides are saved to and read from disk', async () => {
  const errors = console.error;
  console.error = () => {};
  try {
    await store.putGuide({ slug: 'kv-down', app: { name: 'KV Down' } });
    assert.ok(fs.existsSync(path.join(tmp, 'kv-down.json')));
    assert.equal((await store.getGuide('kv-down')).app.name, 'KV Down');
    assert.ok((await store.allGuides()).has('notion'), 'library still served');
    assert.equal(await store.getGuide('../secrets'), null);
  } finally {
    console.error = errors;
  }
});

test('KV unreachable: counters fall back to memory and still count', async () => {
  const errors = console.error;
  console.error = () => {};
  try {
    assert.equal(await store.bump('t', 60), 1);
    assert.equal(await store.bump('t', 60), 2);
  } finally {
    console.error = errors;
  }
});

test('OpenAI-compatible client: clear errors for bad key, no credits; retries 5xx', async () => {
  let n = 0;
  const replies = [
    [401, { error: { message: 'bad key' } }],
    [402, { error: { message: 'requires more credits' } }],
    [503, { error: { message: 'busy' } }],
    [200, { choices: [{ message: { content: 'hi' } }] }],
  ];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const [status, body] = replies[n++];
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const llm = { provider: 'openai', baseUrl: `http://127.0.0.1:${server.address().port}`, apiKey: 'sk-test' };
  try {
    await assert.rejects(chat({ model: 'openai/gpt-5.5', messages: [] }, { llm }), (e) => e.fatal && /OpenAI rejected the API key/.test(e.message));
    await assert.rejects(chat({ model: 'openai/gpt-5.5', messages: [] }, { llm }), (e) => e.fatal && /out of credits/.test(e.message));
    const ok = await chat({ model: 'openai/gpt-5.5', messages: [] }, { llm, retries: 1 }); // 503 then 200
    assert.equal(ok.choices[0].message.content, 'hi');
  } finally {
    server.close();
  }
});

test('chat() refuses to send Claude keys to the OpenAI-compatible client', async () => {
  await assert.rejects(chat({ model: 'x', messages: [] }, { llm: { provider: 'anthropic', apiKey: 'sk-ant-x' } }), /lib\/claude\.js/);
  await assert.rejects(chat({ model: 'x', messages: [] }, { llm: null }), /No API key/);
});

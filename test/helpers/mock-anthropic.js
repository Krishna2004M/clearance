// A local stand-in for the Anthropic Messages API (streaming), so the Claude paths can be
// tested offline with no real key and no cost. `respond(body, n)` returns either
// { status, error } for an HTTP error or { content, stop_reason } for a message.
import http from 'node:http';

function sseMessage({ content = [], stop_reason = 'end_turn', stop_details = null, usage = {} }) {
  const out = [];
  const ev = (type, data) => out.push(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  ev('message_start', { message: { id: `msg_${Date.now()}`, type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1, ...usage } } });
  content.forEach((block, index) => {
    if (block.type === 'text') {
      ev('content_block_start', { index, content_block: { type: 'text', text: '' } });
      ev('content_block_delta', { index, delta: { type: 'text_delta', text: block.text } });
    } else if (block.type === 'tool_use' || block.type === 'server_tool_use') {
      ev('content_block_start', { index, content_block: { type: block.type, id: block.id, name: block.name, input: {} } });
      ev('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
    } else {
      ev('content_block_start', { index, content_block: block });
    }
    ev('content_block_stop', { index });
  });
  ev('message_delta', { delta: { stop_reason, stop_sequence: null, ...(stop_details ? { stop_details } : {}) }, usage: { output_tokens: 50 } });
  ev('message_stop', {});
  return out.join('');
}

export async function startMockAnthropic(respond) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      requests.push({ url: req.url, headers: req.headers, body });
      const r = respond(body, requests.length - 1, req.headers) || { content: [{ type: 'text', text: '{}' }] };
      if (r.status) {
        res.writeHead(r.status, { 'content-type': 'application/json', 'retry-after-ms': '1', 'request-id': 'req_mock' });
        return res.end(JSON.stringify({ type: 'error', error: { type: r.errorType || 'api_error', message: r.error || 'mock error' } }));
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'request-id': 'req_mock' });
      res.end(sseMessage(r));
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, requests, close: () => new Promise((ok) => server.close(ok)) };
}

export const text = (t) => ({ type: 'text', text: typeof t === 'string' ? t : JSON.stringify(t) });
export const search = (id, query) => [
  { type: 'server_tool_use', id, name: 'web_search', input: { query } },
  { type: 'web_search_tool_result', tool_use_id: id, content: [] },
];
export const fetchCall = (id, url) => ({ type: 'tool_use', id, name: 'fetch_page', input: { url } });

// Research findings a real run could return. Endpoints are left empty so no probe hits
// the network; sources use the reserved .invalid TLD so link checks fail fast offline.
export const FINDINGS = {
  app_name: 'Acme CRM',
  provider: 'Acme Inc.',
  website: 'https://acme.invalid',
  category: 'CRM',
  is_real_app: true,
  oauth_supported: 'yes',
  developer_portal_url: null,
  authorize_url: null,
  token_url: null,
  discovery_url: null,
  facts: [
    { topic: 'registration', claim: 'Apps are created in the developer hub.', source_url: 'https://docs.acme.invalid/apps', source_kind: 'official_docs', quote: '' },
    { topic: 'review', claim: 'Marketplace listing is optional.', source_url: 'https://docs.acme.invalid/apps.md', source_kind: 'official_docs', quote: '' },
  ],
  open_questions: [],
};

// Shared fixtures: one seeded page and three facts that hit each outcome of the quote check.
export const SEED = { url: 'https://docs.acme.invalid/apps', title: 'Acme apps', text: 'Create apps in the developer hub. To go public, Acme reviews every public app within 10 business days. Client ID and redirect URI are set per app; OAuth scopes are listed below.' };
export const QUOTED = {
  ...FINDINGS,
  facts: [
    { topic: 'review', claim: 'Public apps are reviewed within 10 business days.', source_url: 'https://docs.acme.invalid/apps', source_kind: 'official_docs', quote: '“Acme reviews every public app within 10 business days.”' },
    { topic: 'review', claim: 'No review is ever needed.', source_url: 'https://docs.acme.invalid/apps/', source_kind: 'official_docs', quote: 'Apps never need any review before going public' },
    { topic: 'scopes', claim: 'Scopes are granular.', source_url: 'https://docs.acme.invalid/scopes', source_kind: 'official_docs', quote: 'Scopes are granular per resource' },
    { topic: 'other', claim: 'Something from memory.', source_url: 'https://docs.acme.invalid/apps', source_kind: 'official_docs', quote: '' },
  ],
};


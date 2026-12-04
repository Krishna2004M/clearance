import { config, GEMINI_BASE, GEMINI_SEARCH } from './env.js';

// Resolve an LLM connection from a key: "sk-ant-" is Anthropic, "sk-or-" OpenRouter, "AIza" Google
// (Gemini), other "sk-" OpenAI.
export function llmFromKey(key) {
  const k = String(key || '').trim().replace(/^["']|["']$/g, '');
  if (!k) return null;
  if (k.startsWith('sk-ant-')) return { provider: 'anthropic', apiKey: k };
  if (k.startsWith('AIza')) return { provider: 'google', baseUrl: GEMINI_BASE, searchUrl: GEMINI_SEARCH, apiKey: k };
  const or = k.startsWith('sk-or-');
  return { provider: or ? 'openrouter' : 'openai', baseUrl: or ? 'https://openrouter.ai/api/v1' : 'https://api.openai.com/v1', apiKey: k };
}

// Model ids use OpenRouter naming ("openai/gpt-5.5"); map them for direct OpenAI use.
// Claude runs use one model for every stage.
export function modelFor(llm, model) {
  if (llm.provider === 'anthropic') return config.claudeModel;
  if (llm.provider === 'google') return /^gemini/.test(model) ? model : config.geminiModel;
  return llm.provider === 'openai' ? model.replace(/^openai\//, '') : model;
}

// Provider-agnostic Chat Completions client with retries and clear, non-retried
// errors for bad keys and empty balances.
export async function chat(body, { llm = config.llm, timeoutMs = 240_000, retries = 2 } = {}) {
  if (!llm?.apiKey) throw Object.assign(new Error('No API key. Paste an Anthropic, OpenAI, OpenRouter or Google key on the Generate page.'), { fatal: true });
  if (llm.provider === 'anthropic') throw new Error('chat() is the OpenAI-compatible client; Claude runs go through lib/claude.js');
  const payload = { ...body, model: modelFor(llm, body.model) };
  if (llm.provider === 'openrouter') payload.usage = { include: true };
  else if (llm.provider === 'google') {
    // Gemini's OpenAI-compatible endpoint: standard names; no OpenRouter plugins or OpenAI-only
    // "strict" flags. Large JSON schemas go into the prompt instead of response_format (the
    // reply is parsed and schema-checked downstream, as on the Claude path).
    delete payload.plugins;
    if (payload.reasoning) (payload.reasoning_effort = payload.reasoning.effort), delete payload.reasoning;
    if (payload.tools) payload.tools = payload.tools.map((t) => (t.function ? { ...t, function: { ...t.function, strict: undefined } } : t));
    const schema = payload.response_format?.json_schema?.schema;
    if (schema) {
      delete payload.response_format;
      payload.messages = [...payload.messages, { role: 'system', content: `Reply with ONLY a JSON object (no prose, no code fence) matching this JSON schema:\n${JSON.stringify(schema)}` }];
    }
  } else {
    // OpenAI Chat Completions naming for GPT-5-family models.
    delete payload.plugins;
    if (payload.max_tokens) (payload.max_completion_tokens = payload.max_tokens), delete payload.max_tokens;
    if (payload.reasoning) (payload.reasoning_effort = payload.reasoning.effort), delete payload.reasoning;
  }
  const label = { openrouter: 'OpenRouter', google: 'Google Gemini' }[llm.provider] || 'OpenAI';
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(`${llm.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${llm.apiKey}`, 'Content-Type': 'application/json', 'HTTP-Referer': 'https://clearance.app', 'X-Title': 'Clearance' },
        body: JSON.stringify(payload),
        signal: ctrl.signal,
      });
      const json = await res.json().catch(() => ({}));
      // Google may wrap the error in an array.
      const msg = (Array.isArray(json) ? json[0] : json)?.error?.message || '';
      if (res.ok && !json.error) return json;
      // Google answers a bad key with 400 API_KEY_INVALID rather than 401.
      if (res.status === 401 || res.status === 403 || /API key not valid|API_KEY_INVALID/i.test(msg) || /API_KEY_INVALID/.test(JSON.stringify(json?.error?.details || json?.[0]?.error?.details || ''))) throw Object.assign(new Error(`${label} rejected the API key (HTTP ${res.status}). Check the key and try again.`), { fatal: true, keyProblem: 'auth' });
      if (res.status === 402 || json?.error?.code === 402 || json?.error?.code === 'insufficient_quota' || /requires more credits|no credits|exceeded your current quota/i.test(msg)) {
        const text = llm.provider === 'google' ? 'The Google Gemini quota for this API key is used up (free-tier limit or billing). Check it in Google AI Studio, then try again.' : `The ${label} account for this API key is out of credits. Add credits to that account, then try again.`;
        throw Object.assign(new Error(text), { fatal: true, keyProblem: 'credits' });
      }
      lastErr = Object.assign(new Error(`${label} ${res.status}: ${msg || res.statusText}`), res.status === 429 ? { keyProblem: 'rate' } : {});
      if (res.status !== 429 && res.status < 500) throw Object.assign(lastErr, { fatal: true });
    } catch (e) {
      if (e.fatal) throw e;
      lastErr = e.name === 'AbortError' ? new Error('LLM request timed out') : e;
    } finally {
      clearTimeout(timer);
    }
    await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
  }
  throw lastErr;
}

export const messageOf = (res) => res?.choices?.[0]?.message || {};

export function parseJson(text) {
  if (!text) throw new Error('empty model output');
  try {
    return JSON.parse(text);
  } catch {
    const m = text.match(/\{[\s\S]*\}/);
    if (m) return JSON.parse(m[0]);
    throw new Error('model did not return JSON');
  }
}

export const jsonFormat = (name, schema) => ({ type: 'json_schema', json_schema: { name, strict: true, schema } });

// Build an OpenAI strict-mode JSON schema object: every key required, no extras.
export const S = {
  obj: (properties) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false }),
  arr: (items) => ({ type: 'array', items }),
  str: (description) => (description ? { type: 'string', description } : { type: 'string' }),
  nstr: (description) => ({ type: ['string', 'null'], ...(description ? { description } : {}) }),
  num: (description) => ({ type: ['number', 'null'], ...(description ? { description } : {}) }),
  bool: () => ({ type: 'boolean' }),
  enm: (values, description) => ({ type: 'string', enum: values, ...(description ? { description } : {}) }),
};

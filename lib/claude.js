// Claude (Anthropic) provider for the research and writer stages.
// Uses the official SDK; the OpenAI/OpenRouter path in llm.js is untouched.
import Anthropic from '@anthropic-ai/sdk';
import { config } from './env.js';
import { fetchPage } from './tools.js';
import { parseJson } from './llm.js';
import { sourceKey } from './evidence.js';
import { seedBlock } from './seed.js';

// USD per million tokens (5-minute cache writes at 1.25x input), plus web search per request.
const PRICES = {
  opus: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  sonnet: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  haiku: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
};
const SEARCH_EACH = 0.01;
const priceFor = (model) => PRICES[Object.keys(PRICES).find((k) => String(model).includes(k)) || 'opus'];

const fatal = (message) => Object.assign(new Error(message), { fatal: true });

function wrapError(e) {
  // keyProblem marks failures caused by the key itself (auth, credits, rate), not by the request.
  if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) return Object.assign(fatal(`Anthropic rejected the API key (HTTP ${e.status}). Check the key and try again.`), { keyProblem: 'auth' });
  // A low balance arrives as 402, or as 400 "Your credit balance is too low…".
  if (e instanceof Anthropic.PaymentRequiredError || (e instanceof Anthropic.BadRequestError && /credit balance|billing/i.test(e.message))) return Object.assign(fatal('The Anthropic account for this API key is out of credits. Add credits, then try again.'), { keyProblem: 'credits' });
  if (e instanceof Anthropic.BadRequestError) return Object.assign(fatal(`Anthropic API rejected the request: ${e.message}`), { badRequest: true });
  if (e instanceof Anthropic.RateLimitError) return Object.assign(new Error('Anthropic rate limit reached. Try again in a minute.'), { keyProblem: 'rate' });
  if (e instanceof Anthropic.APIError) return new Error(`Anthropic API error ${e.status ?? ''}: ${e.message}`.trim());
  return e;
}

function addCost(cost, usage, model) {
  if (!usage) return;
  const p = priceFor(model);
  cost.usd +=
    ((usage.input_tokens || 0) * p.input +
      (usage.output_tokens || 0) * p.output +
      (usage.cache_read_input_tokens || 0) * p.cacheRead +
      (usage.cache_creation_input_tokens || 0) * p.cacheWrite) /
      1e6 +
    (usage.server_tool_use?.web_search_requests || 0) * SEARCH_EACH;
}

const clientFor = (llm) => new Anthropic({ apiKey: llm.apiKey, maxRetries: 2, timeout: 300_000 });

// One streamed request (long outputs), with server-side fallback if the model declines.
// onText(chars) reports how much text has streamed so far (used for writer progress).
async function send(client, params, onText) {
  let msg;
  try {
    const stream = client.beta.messages.stream({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' });
    if (onText) {
      let chars = 0;
      stream.on('text', (t) => onText((chars += t.length)));
    }
    msg = await stream.finalMessage();
  } catch (e) {
    throw wrapError(e);
  }
  if (msg.stop_reason === 'refusal') throw fatal(`Claude declined this request${msg.stop_details?.category ? ` (${msg.stop_details.category})` : ''}. Try a different app name.`);
  return msg;
}

const textOf = (msg) => msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');

const FETCH_TOOL = {
  name: 'fetch_page',
  description: 'Fetch a public web page (e.g. an official developer docs page) and return its readable text. Use it to read pages found with web_search.',
  strict: true,
  input_schema: { type: 'object', properties: { url: { type: 'string', description: 'Absolute http(s) URL' } }, required: ['url'], additionalProperties: false },
};

// Research loop: Claude's server-side web_search plus our own fetch_page (SSRF-guarded,
// and the only way a page counts as "read" for evidence). The request prefix (system,
// tools) stays fixed and messages are append-only, so caching and thinking replay hold.
// seeds: pages the code already read (seed.js); pages: every page's text, for the quote check.
export async function claudeResearch(appInput, emit, cost, { systemPrompt, schema, maxTurns, maxFetches, minFetches, minSearches = 0, maxSearches, seeds = [] }) {
  const client = clientFor(cost.llm);
  const system = `${systemPrompt}\n\nWhen you are done, reply with ONLY a JSON object (no prose, no code fence) that matches this JSON schema:\n${JSON.stringify(schema)}`;
  const tools = [{ type: 'web_search_20260209', name: 'web_search', max_uses: maxSearches }, FETCH_TOOL];
  const messages = [{ role: 'user', content: `Product to investigate: ${appInput}${seedBlock(seeds)}` }];
  const citations = new Map(seeds.map((p) => [p.url, { title: p.title || '' }]));
  const pages = new Map(seeds.map((p) => [sourceKey(p.url), p.text]));
  let fetches = 0;
  let searches = 0;
  const seenSearch = new Set(); // block ids: a resumed (pause_turn) turn must not count a search twice
  for (let turn = 0; turn < maxTurns + 3; turn++) {
    const msg = await send(client, {
      model: config.claudeResearchModel,
      max_tokens: 16000,
      system,
      tools,
      messages,
      cache_control: { type: 'ephemeral' },
      output_config: { effort: 'low' },
    });
    addCost(cost, msg.usage, config.claudeResearchModel);
    const overBudget = cost.usd >= config.researchBudgetUsd;
    for (const b of msg.content) {
      if (b.type === 'server_tool_use' && b.name === 'web_search' && !seenSearch.has(b.id)) {
        seenSearch.add(b.id);
        searches++;
        emit({ type: 'search', query: String(b.input?.query || '') });
      }
    }
    messages.push({ role: 'assistant', content: msg.content });
    if (msg.stop_reason === 'pause_turn') continue; // server-side search loop paused; resend to resume

    const calls = msg.content.filter((b) => b.type === 'tool_use');
    if (!calls.length) {
      if (fetches < minFetches && turn < maxTurns - 1) {
        messages.push({ role: 'user', content: `You have read ${fetches + seeds.length} pages. Answers from memory are not acceptable. Call fetch_page on the provider's official developer docs (at least ${minFetches} pages: OAuth/authorization guide, app registration/quota or review policy, scopes) before returning the JSON.` });
        continue;
      }
      // Docs alone miss policy changes and real review timelines: require a few searches.
      if (searches < minSearches && turn < maxTurns - 1) {
        messages.push({ role: 'user', content: `Before returning the JSON, use web_search (at least ${minSearches - searches} more) for recent changes to this provider's app review or API access policy (2025-2026) and for developer reports of how long review or approval actually takes. Fetch an official page if a search turns up a policy change. Then return ONLY the final JSON.` });
        continue;
      }
      try {
        return { findings: parseJson(textOf(msg)), stats: { searches, fetches, seeded: seeds.length }, citations, pages };
      } catch {
        if (turn >= maxTurns + 1) throw new Error('Research agent returned malformed output');
        messages.push({ role: 'user', content: 'Return ONLY the final JSON object now, matching the schema. No prose.' });
        continue;
      }
    }

    const results = [];
    for (const call of calls) {
      const url = typeof call.input?.url === 'string' ? call.input.url : '';
      let result;
      if (call.name !== 'fetch_page' || !/^https?:\/\//i.test(url)) result = { ok: false, error: 'fetch_page needs an absolute http(s) url' };
      else if (fetches >= maxFetches || overBudget) result = { ok: false, error: 'reading budget exhausted; finish with what you have' };
      else {
        fetches++;
        emit({ type: 'read', url, via: 'fetch' });
        result = await fetchPage(url);
        emit({ type: 'read_done', url, ok: result.ok, status: result.status });
        if (result.ok) citations.set(url, { title: result.title || '' }), pages.set(sourceKey(url), result.text || '');
      }
      results.push({ type: 'tool_result', tool_use_id: call.id, content: JSON.stringify(result), ...(result.ok === false ? { is_error: true } : {}) });
    }
    if (overBudget && !cost.budgetNoted) {
      cost.budgetNoted = true;
      emit({ type: 'note', message: 'Research spending cap reached: finishing with what has been read so far' });
    }
    if (turn >= maxTurns - 1 || fetches >= maxFetches || overBudget) results.push({ type: 'text', text: 'Reading budget reached. Do not call more tools. Return ONLY the final JSON object now.' });
    messages.push({ role: 'user', content: results });
  }
  throw new Error('Research agent did not finish');
}

// Writer: one call with the schema in the system prompt. The guide schema is too large for
// structured outputs (the API rejects it: "compiled grammar is too large"), so the JSON is
// parsed from text; the score and evidence passes downstream check what comes back.
export async function claudeWrite(payload, cost, { systemPrompt, schema }) {
  const client = clientFor(cost.llm);
  // Report drafting progress about every 1,500 characters, so the page shows real movement and
  // the stream never sits idle while the guide is written.
  let reported = 0;
  const onText = (chars) => {
    if (chars - reported < 1500) return;
    reported = chars;
    cost.emit?.({ type: 'progress', stage: 'write', words: Math.round(chars / 6) });
  };
  const msg = await send(client, {
    model: config.claudeWriterModel,
    max_tokens: 32000,
    system: `${systemPrompt}\n\nReply with ONLY a JSON object (no prose, no code fence) matching this JSON schema:\n${JSON.stringify(schema)}`,
    messages: [{ role: 'user', content: JSON.stringify(payload) }],
    output_config: { effort: 'medium' },
  }, onText);
  addCost(cost, msg.usage, config.claudeWriterModel);
  if (msg.stop_reason === 'max_tokens') throw new Error('The guide was cut off (output limit). Try again.');
  return parseJson(textOf(msg));
}

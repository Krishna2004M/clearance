import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config, ROOT } from './lib/env.js';
import { generateGuide } from './lib/agent.js';
import { llmFromKey } from './lib/llm.js';
import { toMarkdown } from './lib/markdown.js';
import { catalog, findToolkit, slugify } from './lib/catalog.js';
import { RUBRIC, LEVELS, FACTOR_LABELS } from './lib/score.js';
import { getGuide, putGuide, allGuides, bump, kvEnabled, inLibrary } from './lib/store.js';

// Without KV on Vercel, live-generated guides sit on temporary disk and their links aren't permanent.
const persistent = () => kvEnabled || !config.onVercel;

const PUBLIC = path.join(ROOT, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json', '.ico': 'image/x-icon' };
const SPA_ROUTES = [/^\/$/, /^\/guide\/[a-z0-9-]+\/?$/, /^\/generate\/?$/, /^\/how-it-works\/?$/];
async function listGuides() {
  const seen = new Map();
  for (const [slug, g] of await allGuides()) {
    {
      try {
        seen.set(slug, {
          slug: g.slug,
          name: g.app.name,
          provider: g.app.provider,
          category: g.app.category,
          website: g.app.website,
          one_liner: g.app.one_liner,
          level: g.score.level,
          label: g.score.label,
          total: g.score.total,
          production_review: g.factors.production_review.value,
          wait: [g.factors.review_wait.min_days, g.factors.review_wait.max_days],
          production_days: [g.effort.production_days_min, g.effort.production_days_max],
          first_test_minutes: g.effort.time_to_first_test_minutes,
          confidence: g.confidence.level,
          composio: g.composio,
          generated_at: g.generated_at,
          origin: g.origin || 'library',
        });
      } catch {}
    }
  }
  return [...seen.values()].sort((a, b) => a.level - b.level || a.total - b.total || a.name.localeCompare(b.name));
}

// Read-only API answers may be cached at Vercel's edge (`cdn` seconds, then served stale while
// it refreshes), so most visits never wait on a cold serverless start. Errors are never cached.
const json = (res, code, body, cdn = 0) => {
  const cache = cdn && code === 200 ? `public, max-age=0, s-maxage=${cdn}, stale-while-revalidate=86400` : 'no-store';
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': cache });
  res.end(JSON.stringify(body));
};

function readBody(req, limit = 4096) {
  return new Promise((resolve) => {
    if (req.body !== undefined) {
      // Vercel's Node runtime buffers and exposes the body; plain Node leaves it undefined.
      const b = req.body;
      if (typeof b === 'string' || Buffer.isBuffer(b)) {
        try {
          return resolve(JSON.parse(String(b) || '{}'));
        } catch {
          return resolve({});
        }
      }
      return resolve(b || {});
    }
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > limit) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(data || '{}'));
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

// ---- Live generation: one run per slug, any number of viewers ----
const inflight = new Map(); // slug -> { events: [], clients: Set<res> }
// On Vercel the platform sets these headers itself; elsewhere x-forwarded-for can be spoofed,
// which is why the daily cap (not per-IP) is the real spend backstop.
const clientIp = (req) => String(req.headers['x-vercel-forwarded-for'] || req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
// Keys look like sk-…, sk-ant-…, sk-or-…; anything else is a paste mistake, not a key to send upstream.
const KEY_RE = /^(sk-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{30,})$/; // OpenAI-style or Google AI Studio keys

// The demo's own key can stop working (out of credits, revoked, rate-limited). When a run on it
// fails for one of those reasons, park it for a while so the page asks visitors for their own key
// up front instead of letting each of them wait for the same failure.
let serverKeyDown = null; // { reason: 'auth' | 'credits' | 'rate', until }
const PARK_MS = { auth: 30 * 60_000, credits: 30 * 60_000, rate: 2 * 60_000 };
const serverKeyOk = () => !!config.llm && !(serverKeyDown && serverKeyDown.until > Date.now());
const OWN_KEY = 'Add your own Anthropic, OpenAI, OpenRouter or Google API key and press Generate to run it now.';
function needKeyMessage(reason) {
  if (reason === 'credits') return `This demo's API key is out of credits. ${OWN_KEY}`;
  if (reason === 'auth') return `This demo's API key isn't working right now. ${OWN_KEY}`;
  if (reason === 'rate') return `This demo's API key is busy (rate-limited). ${OWN_KEY} Or try again in a couple of minutes.`;
  return `This demo has no API key of its own. ${OWN_KEY}`;
}
// Runs on the server's key get a tight per-IP limit and a global daily cap (shared across
// instances when KV is configured). A visitor's own key only gets the looser per-IP limit.
async function limitMessage(ip, serverKey) {
  const hour = Math.floor(Date.now() / 3600_000);
  if (serverKey) {
    if ((await bump(`srv-ip:${ip}:${hour}`, 3600)) > config.serverRunsPerIpHour) return `You've used this demo's ${config.serverRunsPerIpHour} free runs for the hour. ${OWN_KEY}`;
    if ((await bump(`srv-day:${new Date().toISOString().slice(0, 10)}`, 86400)) > config.serverRunsPerDay) return `Today's free demo runs are used up. ${OWN_KEY}`;
    return null;
  }
  if ((await bump(`ip:${ip}:${hour}`, 3600)) > Number(process.env.GEN_PER_HOUR || 20)) return 'Hourly generation limit reached for this demo.';
  return null;
}
const sse = (res, event) => res.write(`data: ${JSON.stringify(event)}\n\n`);

async function handleGenerate(req, res, url) {
  // POST {app, force, key}: the visitor's key is used for this run only and never stored or logged.
  const body = req.method === 'POST' ? await readBody(req) : {};
  const app = String(body.app || url.searchParams.get('app') || '').trim().slice(0, 120);
  const force = body.force === true || url.searchParams.get('force') === '1';
  const ownLlm = llmFromKey(body.key);
  const llm = ownLlm || (serverKeyOk() ? config.llm : null);
  if (!app) return json(res, 400, { error: 'Enter an app name or website.' });
  if (ownLlm && !KEY_RE.test(ownLlm.apiKey)) return json(res, 400, { error: "That doesn't look like an API key. Anthropic keys start with sk-ant-, OpenAI keys with sk-, OpenRouter keys with sk-or-, Google keys with AIza." });
  // A re-run from a guide page passes its slug, so it replaces that guide rather than
  // creating a second one under whatever slug the app name maps to.
  const wanted = String(body.slug || url.searchParams.get('slug') || '');
  const toolkit = findToolkit(app);
  // Input with no Latin letters or digits (e.g. a name in another script) slugifies to the
  // placeholder "app"; let the agent name the guide from the product it finds instead.
  const derived = slugify(app);
  const generic = derived === 'app' && !/^app$/i.test(app);
  const slug = force && wanted && (await getGuide(wanted)) ? wanted : toolkit?.slug || (generic ? null : derived);
  const runKey = slug || `input:${app.toLowerCase()}`;

  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  const ping = setInterval(() => res.write(': ping\n\n'), 15000);
  const stop = () => clearInterval(ping);
  req.on('close', () => {
    stop();
    inflight.get(runKey)?.clients.delete(res);
  });

  if (!force && slug && (await getGuide(slug))) {
    sse(res, { type: 'exists', slug });
    stop();
    return res.end();
  }
  let run = inflight.get(runKey);
  if (run) {
    run.events.forEach((e) => sse(res, e));
    run.clients.add(res);
    return run.promise.finally(stop);
  }
  const fail = (message, extra = {}) => {
    sse(res, { type: 'error', message, ...extra });
    stop();
    res.end();
  };
  if (!llm) return fail(needKeyMessage(config.llm ? serverKeyDown?.reason : null), { need_key: true });
  if (inflight.size >= config.maxConcurrentGenerations) return fail('The agent is busy with other guides. Try again in a minute.');

  // Reserve the run before any await, so a second request for the same app that arrives
  // while the limits are checked joins this run instead of starting (and paying for) another.
  let finish;
  run = { events: [], clients: new Set([res]), promise: new Promise((r) => (finish = r)) };
  inflight.set(runKey, run);
  const emit = (e) => {
    const ev = { ...e, t: Date.now() };
    run.events.push(ev);
    for (const c of run.clients) sse(c, ev);
  };
  const close = () => {
    inflight.delete(runKey);
    stop();
    for (const c of run.clients) c.end();
    finish();
  };
  const limited = await limitMessage(clientIp(req), !ownLlm);
  if (limited) {
    emit({ type: 'error', message: limited, need_key: !ownLlm });
    close();
    return run.promise;
  }

  emit({ type: 'start', slug, app });
  generateGuide(app, emit, { slug: slug || undefined, llm })
    .then(async (doc) => {
      doc.origin = 'generated';
      try {
        await putGuide(doc);
      } catch (e) {
        console.error('save failed', e.message);
      }
      // Ship the guide with the event: on serverless hosts the next request may hit another instance.
      emit({ type: 'done', slug: doc.slug, seconds: doc.generation_seconds, cost_usd: doc.cost_usd, guide: doc, markdown: toMarkdown(doc) });
    })
    .catch((e) => {
      if (!e.keyProblem) return emit({ type: 'error', message: e.message });
      // The visitor's own key failed: say so and point at the key field.
      if (ownLlm) return emit({ type: 'error', message: `Your API key didn't work: ${e.message}`, key_error: true });
      // The demo's key failed: park it and ask for the visitor's key.
      serverKeyDown = { reason: e.keyProblem, until: Date.now() + PARK_MS[e.keyProblem] };
      console.error(`server key parked (${e.keyProblem}): ${e.message}`);
      emit({ type: 'error', message: needKeyMessage(e.keyProblem), need_key: true });
    })
    .finally(close);
  return run.promise;
}

function serveStatic(res, pathname) {
  const file = path.normalize(path.join(PUBLIC, pathname));
  if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return false;
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
  return true;
}

export async function handler(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;
  try {
    if (p === '/api/config') return json(res, 200, { server_key: !!config.llm, provider: config.llm?.provider || null, server_runs_per_ip_hour: config.llm ? config.serverRunsPerIpHour : null, server_key_ok: serverKeyOk(), persistent: persistent() }, 30);
    if (p === '/api/guides') {
      const managed = catalog.filter((t) => t.managed).length;
      const guides = await listGuides();
      const have = new Set(guides.map((g) => g.slug));
      // A few well-known catalog apps without a guide yet, for the catalog tile's logo row.
      const sample = catalog.filter((t) => t.logo && !have.has(t.slug)).sort((a, b) => b.toolCount - a.toolCount).slice(0, 5).map((t) => ({ name: t.name, logo: t.logo }));
      return json(res, 200, { guides, catalog: { oauth_apps: catalog.length, managed, byo: catalog.length - managed, sample } }, 60);
    }
    let m = p.match(/^\/api\/guides\/([a-z0-9-]+)\.md$/);
    if (m) {
      const g = await getGuide(m[1]);
      if (!g) return json(res, 404, { error: 'Guide not found' });
      res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Content-Disposition': `inline; filename="${g.slug}-oauth-guide.md"` });
      return res.end(toMarkdown(g, `${req.headers['x-forwarded-proto'] || 'http'}://${req.headers.host}`));
    }
    m = p.match(/^\/api\/guides\/([a-z0-9-]+)$/);
    if (m) {
      const g = await getGuide(m[1]);
      if (!g) return json(res, 404, { error: 'Guide not found' });
      // Library guides ship with the deploy and can be cached; live-only guides can't.
      return persistent() || inLibrary(g.slug) ? json(res, 200, g, inLibrary(g.slug) ? 60 : 0) : json(res, 200, { ...g, ephemeral: true });
    }
    if (p === '/api/catalog') {
      const q = (url.searchParams.get('q') || '').toLowerCase().trim();
      const have = new Set((await listGuides()).map((g) => g.slug));
      const hits = q ? catalog.filter((t) => t.name.toLowerCase().includes(q) || t.slug.includes(q)).sort((a, b) => (a.name.toLowerCase().startsWith(q) ? -1 : 0) - (b.name.toLowerCase().startsWith(q) ? -1 : 0) || b.toolCount - a.toolCount).slice(0, 8) : [];
      return json(res, 200, { results: hits.map((t) => ({ slug: t.slug, name: t.name, logo: t.logo, category: t.category, managed: t.managed, has_guide: have.has(t.slug) })) }, 60);
    }
    if (p === '/api/rubric') return json(res, 200, { rubric: RUBRIC, levels: LEVELS.map((l) => ({ ...l, max: l.max === Infinity ? null : l.max })), labels: FACTOR_LABELS }, 3600);
    if (p === '/api/generate') return await handleGenerate(req, res, url);
    if (SPA_ROUTES.some((r) => r.test(p))) {
      if (serveStatic(res, '/index.html')) return;
      // Serverless bundle has no public/ on disk: serve the bundled shell so the route never hangs.
      const shell = (await import('./lib/data.generated.js')).indexHtml;
      res.writeHead(shell ? 200 : 404, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return res.end(shell || 'Not found');
    }
    if (serveStatic(res, p)) return;
    json(res, 404, { error: 'Not found' });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) json(res, 500, { error: 'Server error' });
    else res.end();
  }
}

// Vercel auto-detects server.js as the entry point and calls its default export (static files in public/ are served by Vercel directly).
export default handler;

// Run as a normal server locally.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  http.createServer(handler).listen(config.port, () => console.log(`Clearance running on http://localhost:${config.port}`));
}

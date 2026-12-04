// Guide storage and counters.
// With KV_REST_API_URL/KV_REST_API_TOKEN (Vercel KV) or UPSTASH_REDIS_REST_URL/TOKEN set,
// generated guides and spend counters live in Redis and survive serverless instance
// recycling. Without them, guides go to disk (data/guides locally, /tmp on Vercel) and
// counters stay in memory.
import fs from 'node:fs';
import path from 'node:path';
import { config } from './env.js';

const KV_URL = (process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/$/, '');
const KV_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
export const kvEnabled = !!(KV_URL && KV_TOKEN);

const PREFIX = 'clearance:';
const GUIDE_KEY = (slug) => `${PREFIX}guide:${slug}`;
const GUIDE_SET = `${PREFIX}guides`;

async function kv(...command) {
  const res = await fetch(KV_URL, { method: 'POST', headers: { Authorization: `Bearer ${KV_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify(command) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.error) throw new Error(`KV ${command[0]} failed: ${body.error || res.status}`);
  return body.result;
}

const DIRS = [...new Set([config.generatedDir, config.libraryDir])]; // generated first: a re-run overrides the library copy
// On serverless hosts data/guides isn't on disk; use the bundled copy (scripts/bundle-data.js).
const BUNDLED = fs.existsSync(config.libraryDir) ? null : (await import('./data.generated.js')).library;

const validSlug = (slug) => /^[a-z0-9-]+$/.test(slug);

// True when the slug ships with the deploy (library), so its link works even without KV.
export const inLibrary = (slug) => validSlug(slug) && (!!BUNDLED?.[slug] || fs.existsSync(path.join(config.libraryDir, `${slug}.json`)));

function readDisk(slug) {
  for (const d of DIRS) {
    const f = path.join(d, `${slug}.json`);
    if (fs.existsSync(f)) {
      try {
        return JSON.parse(fs.readFileSync(f, 'utf8'));
      } catch {}
    }
  }
  return BUNDLED?.[slug] || null;
}

// A guide that ships with the deploy (never a generated one): used to seed research with its checked sources.
export function libraryGuide(slug) {
  if (!validSlug(slug)) return null;
  if (BUNDLED) return BUNDLED[slug] || null;
  const f = path.join(config.libraryDir, `${slug}.json`);
  try {
    const g = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
    return g && g.origin !== 'generated' ? g : null;
  } catch {
    return null;
  }
}

export async function getGuide(slug) {
  if (!validSlug(slug)) return null;
  if (kvEnabled) {
    try {
      const raw = await kv('GET', GUIDE_KEY(slug));
      if (raw) return JSON.parse(raw);
    } catch (e) {
      console.error(e.message);
    }
  }
  return readDisk(slug);
}

export async function putGuide(doc) {
  let stored = false;
  if (kvEnabled) {
    try {
      await kv('SET', GUIDE_KEY(doc.slug), JSON.stringify(doc));
      await kv('SADD', GUIDE_SET, doc.slug);
      stored = true;
    } catch (e) {
      console.error(e.message);
    }
  }
  try {
    fs.mkdirSync(config.generatedDir, { recursive: true });
    fs.writeFileSync(path.join(config.generatedDir, `${doc.slug}.json`), JSON.stringify(doc, null, 2));
    stored = true;
  } catch (e) {
    if (!stored) throw e;
  }
}

export async function allGuides() {
  const docs = new Map();
  if (kvEnabled) {
    try {
      const slugs = (await kv('SMEMBERS', GUIDE_SET)).filter(validSlug);
      if (slugs.length) {
        const raws = await kv('MGET', ...slugs.map(GUIDE_KEY));
        slugs.forEach((s, i) => {
          try {
            if (raws[i]) docs.set(s, JSON.parse(raws[i]));
          } catch {}
        });
      }
    } catch (e) {
      console.error(e.message);
    }
  }
  for (const d of DIRS) {
    if (!fs.existsSync(d)) continue;
    for (const f of fs.readdirSync(d).filter((x) => x.endsWith('.json'))) {
      const slug = f.slice(0, -5);
      if (docs.has(slug)) continue;
      try {
        docs.set(slug, JSON.parse(fs.readFileSync(path.join(d, f), 'utf8')));
      } catch {}
    }
  }
  for (const [slug, g] of Object.entries(BUNDLED || {})) if (!docs.has(slug)) docs.set(slug, g);
  return docs;
}

// Fixed-window counter: returns the count after incrementing. Shared across instances with KV.
const memCounters = new Map();
export async function bump(key, windowSeconds) {
  const k = `${PREFIX}count:${key}`;
  if (kvEnabled) {
    try {
      const n = await kv('INCR', k);
      if (n === 1) await kv('EXPIRE', k, windowSeconds);
      return n;
    } catch (e) {
      console.error(e.message);
    }
  }
  const now = Date.now();
  let c = memCounters.get(k);
  if (!c || c.until <= now) c = { n: 0, until: now + windowSeconds * 1000 };
  c.n++;
  memCounters.set(k, c);
  return c.n;
}

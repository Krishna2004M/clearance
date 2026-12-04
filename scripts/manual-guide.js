#!/usr/bin/env node
// Build a library guide from a hand-researched draft, with NO model and NO API key.
//
//   node scripts/manual-guide.js clio-manage gusto clover   (drafts in data/manual/<slug>.json)
//
// A draft holds what a person read in the official docs: facts with a short quote and the page
// they came from, plus the guide itself with evidence refs. The code then runs the same free,
// model-independent checks the live agent runs, so a hand-written guide meets the same bar:
//   1. reads every cited page and checks each quote is really on it (lib/evidence.js)
//   2. probes the OAuth endpoints and the developer portal (lib/tools.js runProbes)
//   3. checks every source link resolves (checkSources)
//   4. drops refs to sources that failed, downgrades labels it can't back (enforceEvidence)
//   5. scores difficulty and confidence with the same rubric (lib/score.js)
// Probe refs in a draft are written by kind ("@authorize", "@token", "@portal", "@discovery")
// because probe ids are only known after the probes run.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, config } from '../lib/env.js';
import { fetchPage, runProbes, checkSources } from '../lib/tools.js';
import { scoreGuide, enforceEvidence, confidenceFrom } from '../lib/score.js';
import { conformGuide } from '../lib/conform.js';
import { guideSchema } from '../lib/schema.js';
import { composioStatus } from '../lib/catalog.js';
import { sourceKey, checkQuotes, markSources } from '../lib/evidence.js';

const PROBE_KIND = { '@authorize': 'authorize_endpoint', '@token': 'token_endpoint', '@portal': 'developer_portal', '@discovery': 'discovery' };

export async function buildManualGuide(draft) {
  const started = Date.now();
  if (!/^[a-z0-9-]+$/.test(draft.slug || '')) throw new Error(`Slug "${draft.slug}" must be lowercase letters, digits and hyphens (it is the guide's URL)`);
  const sources = draft.sources.map((s, i) => ({ url: sourceKey(s.url), title: s.title || '', kind: s.kind || 'official_docs', id: `S${i + 1}` }));
  const idOf = new Map(sources.map((s) => [s.url, s.id]));
  const findings = { facts: draft.facts.map((f) => ({ ...f, source_url: sourceKey(f.source_url) })) };
  for (const f of findings.facts) if (!idOf.has(f.source_url)) throw new Error(`${draft.slug}: fact cites ${f.source_url}, which is not in sources`);

  // 1. Read every cited page and check each quote against what the code itself read.
  const pages = new Map();
  await Promise.all(sources.map(async (s) => {
    const r = await fetchPage(s.url, 200_000);
    if (r.ok) pages.set(s.url, r.text || '');
  }));
  const quotes = checkQuotes(findings, pages);
  markSources(sources, findings);

  // 2-3. Live probes and link checks, the same functions the agent uses.
  const [probes] = await Promise.all([runProbes({ ...draft.guide.oauth, discovery_url: null, developer_portal_url: draft.guide.app.developer_portal_url }), checkSources(sources)]);
  const probeId = (ref) => probes.find((p) => p.kind === PROBE_KIND[ref])?.id || null;

  // Draft refs: source URLs or "Sn" ids, and probe kinds. Map them to real ids.
  const mapRefs = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(mapRefs);
    if (node.evidence?.refs) node.evidence.refs = node.evidence.refs.map((r) => (PROBE_KIND[r] ? probeId(r) : idOf.get(sourceKey(r)) || r)).filter(Boolean);
    for (const k of Object.keys(node)) if (k !== 'evidence') mapRefs(node[k]);
  };
  const raw = structuredClone(draft.guide);
  mapRefs(raw);
  const { guide, issues, missing } = conformGuide(guideSchema, raw);
  if (missing.length || issues.length) throw new Error(`${draft.slug}: draft does not match the guide schema: ${[...missing, ...issues].join('; ')}`);

  // 4-5. Evidence integrity, score and confidence.
  const usable = sources.filter((s) => !['broken', 'unreachable'].includes(s.reachable) && s.quote_check !== 'failed');
  const evStats = enforceEvidence(guide, new Set(usable.map((s) => s.id)), probes);
  const doc = {
    slug: draft.slug,
    schema_version: 1,
    generated_at: new Date().toISOString(),
    generation_seconds: Math.round((Date.now() - started) / 1000),
    models: { provider: 'none', research: 'hand-researched from official docs, no model API', writer: 'hand-written', web_search: 'none' },
    cost_usd: 0,
    input: draft.input,
    ...guide,
    score: scoreGuide(guide),
    confidence: confidenceFrom(evStats, usable, guide),
    composio: composioStatus(guide.app.name, draft.slug),
    research: { searches: 0, pages_read: pages.size, seeded_pages: 0, facts: findings.facts.length, quotes, open_questions: draft.open_questions || [] },
    probes,
    sources,
    origin: 'manual',
    researched_at: draft.researched_at,
  };
  // Not stored: which facts' quotes failed, so the author can fix the draft.
  const failed = findings.facts.filter((f) => f.quote_check !== 'found').map((f) => `${f.quote_check}: "${f.quote}" (${f.source_url})`);
  return { doc, failed };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const slugs = process.argv.slice(2);
  if (!slugs.length) throw new Error('Usage: node scripts/manual-guide.js <slug…>   (drafts in data/manual/)');
  for (const slug of slugs) {
    const draft = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'manual', `${slug}.json`), 'utf8'));
    const { doc: g, failed } = await buildManualGuide(draft);
    fs.writeFileSync(path.join(config.libraryDir, `${g.slug}.json`), JSON.stringify(g, null, 2));
    const q = g.research.quotes;
    const bad = g.sources.filter((s) => s.reachable !== 'yes' || s.quote_check === 'failed');
    console.log(`${g.slug}: ${g.score.label} (${g.score.total}/15) · confidence ${g.confidence.level} (${g.confidence.supported_pct}% backed) · quotes ${q.found}/${q.checked} found · ${g.probes.filter((p) => p.ok).length}/${g.probes.length} probes ok · ${g.sources.length - bad.length}/${g.sources.length} sources ok`);
    for (const f of failed) console.log(`  ! quote ${f}`);
    for (const s of bad) console.log(`  ! ${s.id} ${s.url}: ${s.reachable}${s.quote_check === 'failed' ? ', quotes not found' : ''}`);
  }
}

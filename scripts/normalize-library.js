// Bring stored library guides in line with the current pipeline rules, without re-running the agent:
//  - probes whose target is a URL template ({shop}, your-domain, ...) were never a real test:
//    mark them not probed, so they can't back a "tested" claim
//  - re-run the evidence integrity pass against usable (non-broken) sources
//  - recompute confidence (key launch facts must be sourced for "high") and the score/blurb
// Idempotent. Usage: node scripts/normalize-library.js && npm run bundle
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../lib/env.js';
import { scoreGuide, enforceEvidence, confidenceFrom } from '../lib/score.js';
import { runProbes } from '../lib/tools.js';

const TEMPLATED = /[{}<>]|\byour[-_]?(domain|instance|tenant|shop|store)\b/i;
const MS_TEMPLATE = /^https:\/\/login\.microsoftonline\.com\/[{<]/i;
const KIND_KEY = { authorize_endpoint: 'authorize_url', token_endpoint: 'token_url', discovery: 'discovery_url' };

for (const f of fs.readdirSync(config.libraryDir).filter((x) => x.endsWith('.json'))) {
  const file = path.join(config.libraryDir, f);
  const g = JSON.parse(fs.readFileSync(file, 'utf8'));
  const changes = [];

  for (const p of g.probes || []) {
    if (!TEMPLATED.test(p.target || '') || p.not_probed) continue;
    // Microsoft's {tenant} has a real multi-tenant value ("common"): probe that for real.
    if (MS_TEMPLATE.test(p.target) && KIND_KEY[p.kind]) {
      const [fresh] = (await runProbes({ [KIND_KEY[p.kind]]: p.target })).filter((r) => r.kind === p.kind);
      if (fresh) {
        Object.assign(p, { ...fresh, id: p.id });
        if (!fresh.data) delete p.data;
        changes.push(`${p.id} re-probed at ${fresh.target} (${fresh.ok ? 'ok' : 'failed'})`);
        continue;
      }
    }
    p.ok = false;
    p.not_probed = true;
    p.summary = 'Not probed: the target is a per-tenant URL template, so there is no single endpoint to test.';
    delete p.data;
    changes.push(`${p.id} not probed (templated URL)`);
    const note = `${p.id} targets a per-tenant URL template (${p.target}) and was not probed; claims that relied on it are sourced or inferred instead.`;
    if (!g.uncertainties.includes(note)) g.uncertainties.push(note);
  }

  const usable = g.sources.filter((s) => !['broken', 'unreachable'].includes(s.reachable));
  const stats = enforceEvidence(g, new Set(usable.map((s) => s.id)), g.probes);
  const prevConf = g.confidence;
  g.confidence = confidenceFrom(stats, usable, g);
  g.confidence.downgraded = (prevConf?.downgraded || 0) + stats.downgraded;
  if (prevConf?.level !== g.confidence.level) changes.push(`confidence ${prevConf?.level} → ${g.confidence.level}`);
  if (stats.downgraded) changes.push(`${stats.downgraded} evidence label(s) downgraded`);

  const prevScore = g.score;
  g.score = scoreGuide(g);
  if (prevScore.total !== g.score.total || prevScore.blurb !== g.score.blurb) changes.push(`score ${prevScore.total} ${prevScore.label} → ${g.score.total} ${g.score.label}`);

  fs.writeFileSync(file, JSON.stringify(g, null, 2));
  console.log(`${g.slug}: ${changes.length ? changes.join('; ') : 'no changes'}`);
}

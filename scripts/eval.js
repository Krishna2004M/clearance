#!/usr/bin/env node
// Score a run against the library guides (the answer key).
//
//   node scripts/eval.js --compare data/guides/gmail.json eval-out/gmail-123.json
//       Offline: compare two guide files. Free.
//
//   node scripts/eval.js --run notion shopify gmail --yes-spend
//       Generates fresh guides for library apps and compares each with the library copy.
//       SPENDS REAL MONEY on the key: EVAL_API_KEY if set (Anthropic, OpenAI, OpenRouter or
//       Google), else the server key from .env. Library sources are NOT handed to the run, so
//       it can't copy its own answer key. Results go to eval-out/ (git-ignored).
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, config } from '../lib/env.js';
import { compareGuides } from '../lib/eval.js';

const args = process.argv.slice(2);
const flag = (f) => args.includes(f);
const names = args.filter((a) => !a.startsWith('--'));

function print(c) {
  console.log(`\n${c.app}: ${c.agreement_pct}% agreement with the library guide (level off by ${c.level_off_by})`);
  for (const r of c.rows) console.log(`  ${r.match ? '✓' : '✗'} ${r.check.padEnd(38)} expected ${String(r.expected).padEnd(26)} got ${r.got}`);
  console.log(`  library: ${JSON.stringify(c.expected)}`);
  console.log(`  this run: ${JSON.stringify(c.got)}`);
}

if (flag('--compare')) {
  const [a, b] = names.map((f) => JSON.parse(fs.readFileSync(f, 'utf8')));
  if (!a || !b) throw new Error('Usage: --compare <library guide.json> <new guide.json>');
  print(compareGuides(a, b));
} else if (flag('--run')) {
  if (!flag('--yes-spend')) {
    console.error('This generates real guides and spends money on the API key. Add --yes-spend to confirm.');
    process.exit(1);
  }
  const { generateGuide } = await import('../lib/agent.js');
  const { llmFromKey } = await import('../lib/llm.js');
  const llm = process.env.EVAL_API_KEY ? llmFromKey(process.env.EVAL_API_KEY) : config.llm;
  if (!llm) throw new Error('No key: set EVAL_API_KEY or a server key in .env');
  const outDir = path.join(ROOT, 'eval-out');
  fs.mkdirSync(outDir, { recursive: true });
  const results = [];
  for (const slug of names) {
    const keyFile = path.join(config.libraryDir, `${slug}.json`);
    if (!fs.existsSync(keyFile)) {
      console.error(`skip ${slug}: no library guide`);
      continue;
    }
    const key = JSON.parse(fs.readFileSync(keyFile, 'utf8'));
    console.log(`\nRunning ${key.app.name} on ${llm.provider}…`);
    try {
      const doc = await generateGuide(key.input || key.app.name, (e) => e.type === 'note' && console.log(`  · ${e.message}`), { slug: `${slug}-eval`, llm, librarySeeds: false });
      fs.writeFileSync(path.join(outDir, `${slug}-${Date.now()}.json`), JSON.stringify(doc, null, 2));
      const c = compareGuides(key, doc);
      results.push(c);
      print(c);
    } catch (e) {
      console.error(`  ${slug} failed: ${e.message}`);
    }
  }
  if (results.length) {
    const avg = (f) => results.reduce((a, r) => a + f(r), 0) / results.length;
    console.log(`\nOverall: ${Math.round(avg((r) => r.agreement_pct))}% agreement, ${results.filter((r) => r.level_off_by === 0).length}/${results.length} exact levels, $${avg((r) => r.got.cost_usd || 0).toFixed(2)} and ${Math.round(avg((r) => r.got.seconds || 0))}s per run on average`);
  }
} else {
  console.log('Usage: node scripts/eval.js --compare <library.json> <new.json>\n       node scripts/eval.js --run <slug…> --yes-spend');
}

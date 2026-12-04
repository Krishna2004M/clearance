// Answer-key comparison: the human-reviewed library guides are the expected answers, and a new
// run (any key, any model) is scored against them on the things that decide a launch plan.
import { FACTOR_LABELS } from './score.js';

const FACTORS = ['production_review', 'security_assessment', 'business_verification', 'gated_access', 'dev_mode_limits', 'customer_admin_approval'];

// Same buckets the difficulty rubric uses for the approval wait.
const waitBucket = (d) => (d == null ? 'unpublished' : d <= 3 ? 'up to 3 days' : d <= 14 ? 'up to 2 weeks' : d <= 42 ? 'up to 6 weeks' : 'over 6 weeks');

const stats = (g) => ({
  level: g.score?.level ?? null,
  confidence: g.confidence?.level ?? null,
  official_sources: (g.sources || []).filter((s) => s.kind === 'official_docs').length,
  quotes_found: g.research?.quotes ? `${g.research.quotes.found}/${g.research.quotes.checked}` : 'n/a',
  pages_read: g.research?.pages_read ?? null,
  cost_usd: g.cost_usd ?? null,
  seconds: g.generation_seconds ?? null,
  model: g.models ? `${g.models.provider ? `${g.models.provider}: ` : ''}${g.models.research}${g.models.writer !== g.models.research ? ` + ${g.models.writer}` : ''}` : null,
});

export function compareGuides(key, got) {
  const rows = [
    { check: 'Difficulty level', expected: key.score?.level, got: got.score?.level },
    ...FACTORS.map((f) => ({ check: FACTOR_LABELS[f], expected: key.factors?.[f]?.value, got: got.factors?.[f]?.value })),
    { check: FACTOR_LABELS.review_wait, expected: waitBucket(key.factors?.review_wait?.max_days), got: waitBucket(got.factors?.review_wait?.max_days) },
    { check: 'OAuth supported', expected: key.oauth_supported, got: got.oauth_supported },
  ].map((r) => ({ ...r, match: r.expected === r.got }));
  const matched = rows.filter((r) => r.match).length;
  return {
    app: key.app?.name || got.app?.name,
    agreement_pct: Math.round((matched / rows.length) * 100),
    level_off_by: Math.abs((key.score?.level ?? 0) - (got.score?.level ?? 0)),
    rows,
    expected: stats(key),
    got: stats(got),
  };
}

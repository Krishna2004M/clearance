// Make model output match a JSON schema (the strict-mode subset in schema.js) before the
// rest of the pipeline touches it. Claude runs parse JSON from text, so a field can be
// missing, null, the wrong type, or an enum in the wrong case. Rather than crash later
// (in scoring, the UI or the Markdown export), fill safe defaults, normalise enums, drop
// unknown keys, and report every repair so the caller can decide if the output is usable.

// Safe fallback per enum, where the first value would understate risk or claim support.
const ENUM_FALLBACK = {
  'evidence.type': 'inferred',
  owner: 'you',
  pkce: 'unknown',
  tier: 'unknown',
  oauth_supported: ['unclear', 'partial'],
  source_kind: 'community_report',
};

const typesOf = (node) => (Array.isArray(node.type) ? node.type : node.anyOf ? node.anyOf.map((n) => n.type) : [node.type]);
const normEnum = (v) => String(v).trim().toLowerCase().replace(/[\s-]+/g, '_');

function fallbackFor(path, values) {
  const key = path.split('.').slice(-2).join('.');
  const leaf = path.split('.').pop().replace(/\[\d+\]$/, '');
  const prefs = [].concat(ENUM_FALLBACK[key] ?? ENUM_FALLBACK[leaf] ?? []);
  return prefs.find((p) => values.includes(p)) ?? values[0];
}

export function conform(schema, value, path = '', issues = []) {
  const types = typesOf(schema);
  const nullable = types.includes('null');
  if (value === undefined || value === null) {
    if (nullable) return null;
    if (value === undefined) issues.push(`${path || 'root'}: missing`);
    else issues.push(`${path || 'root'}: null`);
    value = undefined;
  }
  const t = types.find((x) => x !== 'null');
  if (t === 'object') {
    const src = value && typeof value === 'object' && !Array.isArray(value) ? value : (value !== undefined && issues.push(`${path}: not an object`), {});
    const out = {};
    for (const [k, sub] of Object.entries(schema.properties || {})) out[k] = conform(sub, src[k], path ? `${path}.${k}` : k, issues);
    return out;
  }
  if (t === 'array') {
    if (!Array.isArray(value)) {
      if (value !== undefined) issues.push(`${path}: not an array`);
      return [];
    }
    return value.filter((x) => x !== null && x !== undefined).map((x, i) => conform(schema.items, x, `${path}[${i}]`, issues));
  }
  if (schema.enum) {
    if (value !== undefined && schema.enum.includes(value)) return value;
    if (value !== undefined) {
      const n = normEnum(value);
      const hit = schema.enum.find((e) => normEnum(e) === n);
      if (hit) return hit;
      issues.push(`${path}: "${String(value).slice(0, 40)}" is not one of ${schema.enum.join('/')}`);
    }
    return nullable && value === undefined ? null : fallbackFor(path, schema.enum);
  }
  if (t === 'number') {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
    if (Number.isFinite(n)) return n;
    if (value !== undefined) issues.push(`${path}: not a number`);
    return nullable ? null : 0;
  }
  if (t === 'boolean') {
    if (typeof value === 'boolean') return value;
    if (value === 'true' || value === 'false') return value === 'true';
    if (value !== undefined) issues.push(`${path}: not a boolean`);
    return false;
  }
  // string
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value !== undefined) issues.push(`${path}: not a string`);
  return nullable ? null : '';
}

// Fields without which a guide is not worth showing. Anything else can be defaulted.
export function conformGuide(schema, raw) {
  const issues = [];
  const guide = conform(schema, raw, '', issues);
  const missing = [];
  if (!guide.app.name.trim()) missing.push('app.name');
  if (!guide.headline.trim()) missing.push('headline');
  if (issues.some((i) => i.startsWith('factors.production_review.value:'))) missing.push('factors.production_review');
  if (!guide.phases.some((ph) => ph.steps.length)) missing.push('phases');
  return { guide, issues, missing };
}

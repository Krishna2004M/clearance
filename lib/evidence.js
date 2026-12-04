// Evidence checks that don't depend on which model ran: every research fact carries a short
// quote, and the code checks that the quote really is on the page it cites. A model can still
// miss facts, but it can't pass off a claim as "sourced" when the page doesn't say it.

// One key per page: drop tracking params, fragments, a trailing slash and the ".md"
// raw-markdown variant some docs sites (readme.io) serve, so a page read twice counts once.
export const sourceKey = (url) => {
  try {
    const u = new URL(String(url).replace(/[?&]utm_source=openai$/, ''));
    u.hash = '';
    u.pathname = u.pathname.replace(/\.md$/, '').replace(/\/$/, '') || '/';
    return u.toString();
  } catch {
    return url;
  }
};

const norm = (s) =>
  String(s || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

// True when the quote is on the page: word for word after normalising case, punctuation and
// spacing, or (for quotes of 5+ words) when a same-length run of the page shares 85% of its words,
// which tolerates a dropped "the" or a reflowed list but not a paraphrase.
export function quoteFound(quote, pageText) {
  const q = norm(quote);
  if (!q) return false;
  const t = norm(pageText);
  if (t.includes(q)) return true;
  const qw = q.split(' ');
  if (qw.length < 5) return false;
  const tw = t.split(' ');
  const need = Math.ceil(qw.length * 0.85);
  const want = new Map();
  for (const w of qw) want.set(w, (want.get(w) || 0) + 1);
  for (let i = 0; i + qw.length <= tw.length + 2; i++) {
    const left = new Map(want);
    let hits = 0;
    for (const w of tw.slice(i, i + qw.length + 2)) {
      const n = left.get(w);
      if (n) left.set(w, n - 1), hits++;
    }
    if (hits >= need) return true;
  }
  return false;
}

// Marks each fact: found | not_found (page read, quote not on it) | page_not_read | no_quote.
// `pages` maps sourceKey(url) to the text the code actually read.
export function checkQuotes(findings, pages) {
  const stats = { checked: 0, found: 0, not_found: 0, page_not_read: 0, no_quote: 0 };
  for (const f of findings.facts || []) {
    const text = pages.get(sourceKey(f.source_url));
    if (!String(f.quote || '').trim()) f.quote_check = 'no_quote';
    else if (text == null) f.quote_check = 'page_not_read';
    else f.quote_check = quoteFound(f.quote, text) ? 'found' : 'not_found';
    stats[f.quote_check]++;
    if (f.quote_check === 'found' || f.quote_check === 'not_found') stats.checked++;
  }
  return stats;
}

// Facts cited from pages the model only saw in search results: fetch those pages (no model cost)
// so their quotes can be checked too. Adds what it could read to `pages` and returns it.
export async function fetchUnread(findings, pages, fetchPage, max = 10) {
  const unread = [...new Set((findings.facts || []).filter((f) => String(f.quote || '').trim() && /^https?:\/\//.test(f.source_url || '') && !pages.has(sourceKey(f.source_url))).map((f) => sourceKey(f.source_url)))].slice(0, max);
  const got = await Promise.all(unread.map((u) => fetchPage(u).catch(() => ({ ok: false }))));
  got.forEach((r, i) => r.ok && pages.set(unread[i], r.text || ''));
  return pages;
}

// A source the code read, whose facts all failed the quote check, can't back a "sourced" claim.
export function markSources(sources, findings) {
  const byKey = new Map();
  for (const f of findings.facts || []) {
    const k = sourceKey(f.source_url);
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(f.quote_check);
  }
  for (const s of sources) {
    const checks = byKey.get(s.url) || [];
    if (checks.includes('found')) s.quote_check = 'passed';
    else if (checks.includes('not_found')) s.quote_check = 'failed';
  }
  return sources;
}

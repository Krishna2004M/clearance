# Clearance: know your OAuth approval path before you build

**Composio APM Integrations take-home.** A working product that tells agent builders how hard it is to get a provider OAuth app approved, how long it takes, what can block them, and exactly what an agent can do for them vs. where they must take over. It has a library of ready-made guides plus a live agent that generates a guide for any app.

**Live:** https://clearance-cyan-three.vercel.app · **Source:** https://github.com/Krishna2004M/clearance

**At a glance**
- **Library:** 16 real apps from Easy (Notion) to Very hard (Gmail, LinkedIn, Gusto), each with steps, blockers, effort, and what an agent can do vs. what you must do. See [5. Results](#5-results-across-the-library). Three of them (Clio Manage, Gusto, Clover) are lesser-known bring-your-own apps on Composio, researched by hand with no model and checked by the same code.
- **Live agent:** type any app name or website on **Generate** and watch it research, test endpoints, write and score a guide in about 2–4 minutes.
- **Checked against sources:** what I verified, corrected and couldn't verify is in [the spot-check](#spot-check-what-i-verified-corrected-and-couldnt-verify).
- **Key decisions:** the model extracts facts, code scores them; every claim is labelled tested, sourced or inferred. See [4. Product decisions](#4-product-decisions-and-why). **Limits:** [8. Known limits](#8-known-limits-and-next-steps).

### Try the live agent
1. Open **Generate** and type a company or app name, or paste its website. Which key runs the agent depends on the deployment:
   - **Demo key works:** if the deployment has a server-side key (`ANTHROPIC_API_KEY`), the agent runs on it, within a small per-visitor hourly limit and a daily cap. Nothing to paste.
   - **Your own key, any time:** open **Use your own API key** and paste an **Anthropic** (`sk-ant-…`), **OpenAI** (`sk-…`), **OpenRouter** (`sk-or-…`) or **Google Gemini** (`AIza…`) key to run on it instead and skip the demo limits.
   - **Demo key unavailable:** if there's no server key, or it runs out of credits, is rejected, is rate-limited or hits its caps, the page says so and asks for your key. A demo key that failed is parked (30 minutes, or 2 for a rate limit), so later visitors are asked up front instead of waiting for the same failure.

   A pasted key is used for that run only: it goes to the server over HTTPS and then to the model provider, and is never stored or written into guides.
2. Enter any app name or website, including apps outside the library, and watch it research, test, write and score in about 2 minutes.

Anthropic keys run Claude Opus 5.5 for research and writing, using Claude's server-side web search plus the agent's own SSRF-guarded `fetch_page` tool. OpenAI/OpenRouter keys run GPT-5.5 with web search (OpenAI's `gpt-5-search-api`, or OpenRouter's web plugin). Google AI Studio keys run Gemini (`gemini-flash-latest`) through Google's OpenAI-compatible endpoint, with Grounding with Google Search for web search. The key needs credits or free-tier quota.

**Run time and cost (Claude):** research is the expensive part, because every research turn re-sends the pages and search results read so far. Research reads at most 6 pages of 10k characters and 4 searches, and stops at a hard research spending cap (`RESEARCH_BUDGET_USD`, default $0.60). The writer streams progress to the page. A run's model cost is shown when it finishes.

**Same quality bar for any key or model:** two checks run in code, so they work the same on Claude, GPT, Gemini or any OpenRouter model.
- **The code reads first.** Before the model starts, the code finds and reads up to 3 official OAuth pages itself (developer home → OAuth, review and scopes pages, one docs level deeper if needed; at most 20 seconds). Every model starts from the same evidence and only has to read it. `SEED_PAGES=off` turns it off.
- **Quotes are checked.** Each research fact must copy its supporting words from the page. The code checks the quote against the text it actually fetched; pages the model only saw in search results are fetched by the code so their quotes get checked too. A fact whose quote isn't there reaches the writer without its source link, and a page whose quotes all fail can't back a "sourced" claim. The guide shows how many quotes matched.

### Run locally
```bash
# Node 20+. One dependency: the official Anthropic SDK (npm install)
npm install
cp .env.example .env           # optional: add a server-side key (ANTHROPIC_API_KEY); otherwise paste one in the UI
npm start                      # http://localhost:3344
npm run build:library          # (re)generate the library with the same agent (needs a key in .env)
npm run editorial              # apply the recorded human review pass
npm run normalize              # re-apply current evidence/confidence rules to stored guides, then bundle
npm test                       # 54 offline tests: mock Claude, Gemini and KV, no key, no cost
node scripts/eval.js --compare data/guides/gmail.json <new guide.json>   # score a run against a library guide (free)
node scripts/manual-guide.js gusto        # build a hand-researched guide from data/manual/gusto.json (free, no key)
node scripts/eval.js --run notion shopify gmail --yes-spend               # fresh runs vs the library (SPENDS money; EVAL_API_KEY or .env key)
# Optional env: CLAUDE_RESEARCH_MODEL (claude-opus-5-5), CLAUDE_WRITER_MODEL (claude-opus-5-5), CLAUDE_MODEL (sets both),
#   RESEARCH_BUDGET_USD (0.6), SEED_PAGES (on), GEMINI_MODEL / GEMINI_WRITER_MODEL (gemini-flash-latest), RESEARCH_MODEL / WRITER_MODEL (openai/gpt-5.5), SEARCH_MODEL
# Spend guards for the server key: SERVER_RUNS_PER_IP_HOUR (3), SERVER_RUNS_PER_DAY (25)
# Persistence: KV_REST_API_URL + KV_REST_API_TOKEN (Vercel KV / Upstash) keep generated guides across instances
```
Deploys to Vercel as-is (`vercel deploy`). `server.js` is the entry point, and `npm run bundle` packs the library and catalog into `lib/data.generated.js` so the serverless function ships with them.

---

## 1. The problem, framed

A developer's integration has three layers: **their product** → **a provider OAuth app** (client ID/secret, redirect URIs, scopes, and the provider's approval) → **their users' connections** (tokens per user). The middle layer is where launches stall. Composio's catalog lists 402 OAuth toolkits, and **275 of them (68%) have no Composio-managed app**, so the developer must register their own. Even where a managed app exists, teams bring their own for a branded consent screen, custom scopes, or their own rate limits.

What they actually need to know, in order:
1. **Is this an afternoon or a quarter?** (difficulty and calendar time, with waiting separated from working)
2. **What could block me?** (reviews, security assessments, verification, gated APIs, caps on unapproved apps)
3. **What do I do first, and next?**
4. **What can my agent do, and where must a human step in?**
5. **Can I trust this?** (what was tested vs. read vs. guessed)

## 2. What I built

| Surface | What it does |
|---|---|
| **Library** (`/`) | 16 varied guides sorted easiest → hardest, a 0–15 difficulty spectrum, filters ("Production in ≤ 7 days", "Needs provider review", "Bring your own on Composio"), and search with autocomplete across the library and all 402 Composio OAuth toolkits. |
| **Guide** (`/guide/:app`) | Verdict (difficulty, first-login time, hands-on hours, provider wait, time to production) → **Start here** → Composio managed/BYO callout → rubric breakdown → a phased step-by-step checklist (owner on every step: 🤖 agent / 🧑 you / ⏳ provider; progress saved) → agent-vs-you split → gotchas by impact → "when you're blocked" (symptom → cause → fix) → requirements → scopes by tier → **artifacts the agent prepared** (`.env` template, review-ready scope justifications, auth URL, manifests) → evidence (probes, link-checked sources, uncertainties, human edits). Shareable via link, Markdown, `.md` download, and print-to-PDF. |
| **Live generation** (`/generate`) | Enter any name or URL. The agent researches, tests and writes a guide in about 2 minutes, streaming each search, page read and probe as it happens. Works for apps outside the library and outside Composio's catalog. |
| **How it works** (`/how-it-works`) | Pipeline, evidence labels, the full rubric, and known limits, so a reader can audit any rating. |

## 3. How the agent works

```
Read official pages (code) ──► Research ──► Check quotes (code) ──► Test ──► Write ──► Score
```
0. **Read first** (code, any provider): up to 3 official OAuth/review/scopes pages, handed to the model as already read.
1. **Research** (Claude Opus 5.5, GPT-5.5 or Gemini, each with web search plus a `fetch_page` tool): starts from the pages the code already read, then reads more official docs (up to 6 pages) across 7 areas: registration, distribution and review, verification, gated access, scopes, tokens, and customer-admin approval. Every fact must cite a URL. The output is a strict JSON schema.
2. **Test** (deterministic code, not the LLM):
   - Fetches OIDC/RFC 8414 metadata.
   - Hits the **authorize endpoint with an unregistered client**.
   - POSTs **fake credentials to the token endpoint** (expects `invalid_client`).
   - Checks the developer portal (for example, whether it redirects to sign-in).
   - **Link-checks every cited source.** Bot walls are reported as such, not as broken links.
   - Fetches go through an SSRF guard that blocks private IPs.
3. **Write** (same provider, JSON schema): turns findings and probe results into the guide. Each claim carries an evidence label and refs (`S#` source, `P#` probe).
4. **Score** (code):
   - The model only *extracts* factors. A fixed rubric turns them into points, so the same facts always give the same rating.
   - An **integrity pass** drops refs that don't exist and downgrades labels: "tested" without a passing probe becomes "sourced" or "inferred", and broken sources can't back a claim.
   - **Quote check:** each fact's quote is matched against the page text the code fetched; facts that fail lose their source link, and a page whose quotes all fail can't back a "sourced" claim.
5. **Answer key** (`scripts/eval.js`): the library guides are the expected answers. A fresh run on any key is compared on difficulty level, each rubric factor, the approval wait and OAuth support, with its cost and time. Library sources aren't handed to these runs, so they can't copy the answer.

## 4. Product decisions (and why)

- **Separate "hands-on hours" from "waiting on the provider."** A developer plans these differently. 6 hours of work and 6 weeks of review mean very different things for a launch date.
- **Score the minimum viable path to production, not the gold-plated one.** The first draft rated Linear "Hard" because the agent treated an *optional* directory listing as a required review and counted it three times. I tightened the factor definitions: a listing counts only if the provider technically blocks external users without it, each gate counts once, a nominal one-time fee isn't gating, and every provider wait counts, including verification. Listing-only requirements go in gotchas.
- **Agent-specific constraints matter more than generic OAuth facts.** The research found Slack's 2025 change: unlisted apps get `conversations.history` at **1 request/min, 15 objects** (I verified this against Slack's changelog). For a history-reading agent, that makes Marketplace listing effectively mandatory, so the guide now leads with it.
- **Owner on every step.** "What can the agent do" isn't a separate essay. It's a property of each step, so the hand-off points are explicit and you can filter by them.
- **Composio context on every guide.** If a managed app exists, the best advice is "prototype now with the managed app, follow this guide when you need branding, scopes or quota."
- **Agent drafts, human reviews, both visible.** Library guides went through a recorded editorial pass (`scripts/editorial.js`). Every override shows before → after → reason on the guide. Live-generated guides are marked "not yet reviewed".

## 5. Results across the library

| App | Rating (pts) | Gate | Provider wait | To production | Composio |
|---|---|---|---|---|---|
| Notion | Easy (1) | none | none | same day | managed |
| GitHub | Moderate (2) | listing optional | none | ≤1 day | managed |
| Linear | Moderate (2) | listing optional | none | ≤1 day | managed |
| Microsoft Outlook | Moderate (3) | publisher verification | 1–5 days | ≤5 days | managed |
| Salesforce | Moderate (3) | listing optional, admin install | none | 1–42 days | managed |
| Slack | Moderate (3) | listing optional, but history rate limit | none (≤9 wk if listed) | ≤1 day | managed |
| Xero | Hard (7) | paid tier past 5 tenants | none | same day | **BYO** |
| DocuSign | Hard (8) | Go-Live review + partner program | 0–2 days | 1–3 days | **BYO** |
| HubSpot | Hard (9) | review for sensitive-data scopes | ≤60 days | 1–60 days | managed |
| Shopify | Hard (9) | App Store review + protected data | 1–3 weeks | 1–4 weeks | **BYO** |
| Gmail | Very hard (10) | restricted-scope verification + CASA | 2–7 weeks | 2–10 weeks | managed |
| LinkedIn | Very hard (12) | product access approval | ≤13 weeks | ≤13 weeks | managed |
| Pipedrive *(generated live with Claude, not yet reviewed)* | Easy (1) | listing optional | none (Marketplace: 2 weeks to 2+ months) | 1–3 days | **BYO** |
| Clio Manage *(hand-researched)* | Moderate (3) | developer-account review; listing optional | 1–7 days (est.) | 2–10 days | **BYO** |
| Clover *(hand-researched)* | Hard (7) | developer identity check + app approval, even for private apps | 1–6 weeks (est.) | 10–45 days | **BYO** |
| Gusto *(hand-researched)* | Very hard (15) | partner-only API: pre-approval, security review, QA | 1–4 months (est.) | 30–120 days | **BYO** |

**Evidence:**
- 63 live probes, 54 passed. 4 targeted per-tenant URL templates (Salesforce `<hostname>`, Shopify `{shop}`) and are reported as "not probed", so they back no "tested" claim. Microsoft's `{tenant}` endpoints were probed at `common`.
- Confidence: 10 guides high, 6 medium (LinkedIn, Outlook, Shopify, Clio Manage, Clover and Gusto, where the review-wait estimate is labelled inferred because the provider publishes no timeline).
- 168 cited sources, **all 168 reachable** when checked.
- 856 labelled claims. Average generation time is about 2 minutes.

**Three lesser-known apps, researched without a model.** Clio Manage (legal practice management), Gusto (payroll) and Clover (point of sale) are all in Composio's catalog with no managed app, so every developer must bring their own. Developers rarely know their approval paths in advance, and they span the whole scale: Clio is self-serve, Clover gates every app (even private ones) behind identity checks and review, and Gusto only opens production to approved partners after a security review. I read the official docs page by page and wrote each guide as a draft (`data/manual/*.json`): every fact carries an exact quote and its page. `scripts/manual-guide.js` then runs the same free checks the live agent runs, with no API key:
- reads every cited page and checks each quote is on it: **57/57 quotes found** (18 Gusto, 19 Clio, 20 Clover);
- probes the OAuth endpoints and developer portals: 10/12 passed (Clio and Clover publish no OpenID metadata). The probes also found something the docs don't say: Gusto publishes OpenID metadata, which lists `app.gusto.com/oauth/authorize` and advertises no PKCE;
- link-checks all 23 sources (all reachable) and scores with the same rubric.
None of the three publishes a review timeline, so each wait is an estimate labelled *inferred*, which caps confidence at medium. Clio's guide also labels "listing is optional" as inferred: the docs describe review only for the App Directory, but don't state outright that unlisted apps can serve any firm.

## 6. What is tested, sourced, and uncertain

- **Tested:** endpoints are live and behave like OAuth servers (metadata, unregistered-client handling, `invalid_client` on fake credentials), PKCE methods where metadata publishes them, portal reachability and sign-in walls, and link health of every source.
- **Sourced:** registration paths, review triggers, timelines, caps and scopes. Mostly official docs; community reports (for example Reddit, for LinkedIn wait times) are labelled as community.
- **Not done:** creating real OAuth apps or submitting reviews. That needs the developer's own provider accounts and legal acceptance, which is exactly the "you must" column. Effort estimates are labelled *inferred*. Each guide lists its open questions and how to confirm them.

### Spot-check: what I verified, corrected, and couldn't verify

I re-checked the claims that decide a launch plan against their cited sources on 2026-12-05, using the same fetcher the agent uses. Where the agent's first draft was wrong, the fix is recorded on the guide (before → after → reason).

| Guide | Claim | What the source says today | Result |
|---|---|---|---|
| Slack | Unlisted apps get `conversations.history` at 1 request/min, 15 objects | Slack changelog (S7): "allow 1 request per minute and will return a maximum of 15 objects per request" | **Confirmed.** The agent's draft called this "own-org only" and a delay; review corrected the limit and raised it to a blocker for agents that read history. |
| Shopify | No paid gate; the App Store has a one-time fee | shopify.dev distribution (S2): "requires registering for the Shopify App Store, which has a one-time fee" | **Confirmed.** The draft scored it "paid plan"; corrected to "none" (a one-time fee isn't gating). |
| Shopify | App Store review takes about 1–3 weeks | Shopify's App Store requirements publish no review time | **Can't verify.** The guide labels it *inferred*, which is right. |
| Gmail | Restricted scopes need a security assessment by a Google-selected assessor | Google restricted-scope verification (S6) says so | **Confirmed.** Google served the page in Korean to the checker's location: link checks see what a bot sees. |
| LinkedIn | Most API products need LinkedIn's approval | Microsoft Learn (S3): "Most permissions and partner programs require explicit approval from LinkedIn" | **Confirmed.** The wait (up to 13 weeks) comes only from developer reports on Reddit, labelled *community*; there's no official figure. |
| Outlook | Publisher verification needs a verified Microsoft partner account | Microsoft Entra docs (S4): "using a Microsoft AI Cloud Partner Program (CPP) … account that's been verified" | **Confirmed.** The draft put the wait at 0 days; corrected to 1–5 days, since the rubric counts every provider-side wait, including verification. |

Other corrections from the review pass: Salesforce and Slack security assessments (`conditional` → `none`, because they apply only to the optional listing), and a note on LinkedIn that Sign In with LinkedIn alone would score Easy.

**What I learned**
- The agent's facts were mostly right. Its mistakes were in judgement: it scored optional-listing requirements as mandatory, treated a one-time fee as a paywall, skipped verification waits and under-weighted limits that matter to agents. Each became a rule in the writer prompt and the rubric (score the minimum path, nominal fees aren't gating, count every provider wait, state agent-specific limits).
- Providers rarely publish review times. Only estimates exist (Google), or nothing (Shopify), or only developer reports (LinkedIn). The guides label these *inferred* or *community*, never *sourced*.
- Since then, two checks run in code on every live run: the code reads official pages before the model, and every fact's quote is checked against the page it cites.

**Couldn't verify**
- Real setup attempts. I didn't create OAuth apps or submit reviews: that needs the developer's own provider accounts and accepting legal terms.
- Actual review durations, and per-tenant endpoints such as Shopify's `{shop}` URLs (marked *not probed*).

### Fresh runs vs the reviewed guides

I re-ran three library apps from scratch on Claude Opus 5.5 with the library's sources withheld, and compared each run with the reviewed guide (`node scripts/eval.js --run notion shopify gmail --yes-spend`).

| App | Agreement with reviewed guide | Level | Quotes found on the page | Cost | Time |
|---|---|---|---|---|---|
| Notion | 78% (7 of 9 checks) | 2 vs 1: counted the optional listing | 6/6 | $0.81 | 215 s |
| Shopify | 33% (3 of 9) | 5 vs 4 | 14/14 | $0.57 | 158 s |
| Gmail | stopped during writing | — | 15/17 | — | — |

What this shows: the quote check works (35 of 37 quotes matched their pages word for word; the 2 that didn't were treated as unconfirmed). Rating agreement is the weak spot. Fresh runs read fewer pages than the reviewed guides, so judgement calls (is a listing optional, is a security review conditional) drift by about one level. Both finished runs were rated *low confidence*, so the page flags them as drafts rather than presenting them as reviewed. I stopped further runs to save API credits.

## 7. Edge cases and how they're tested

`npm test` runs 54 tests offline in about 10 seconds. Claude and Vercel KV are replaced by local mock servers, and the tests never read `.env`, so they need no key and cost nothing.

| Area | What can go wrong | What happens |
|---|---|---|
| Model output | Reply isn't JSON, is cut off, or misses fields | Fields are conformed to the schema; missing factors are scored at their lowest value, marked *inferred* and listed as uncertain. A guide missing its name, headline, review gate or steps is retried once, then fails with a clear message. |
| Model errors | Bad key, no credits, rate limit, refusal | Each has a plain-language message; rate limits retry first. |
| Research | Answers from memory, no searches, bad tool URLs, budget exhausted, resumed `pause_turn` | Nudged to read official docs and search for recent changes; bad URLs and budget limits are reported to the model, not thrown; searches are counted once. |
| Input | Empty, junk key, made-up product, name in another script, URL | Rejected before any cost, stopped before writing, or given a real slug from the product found. |
| Spend | Repeat visitors, many visitors, two people asking for the same app | Per-visitor hourly limit and a global daily cap on the server key; concurrent requests for one app share a single run. |
| Keys | Demo key out of credits, rejected or rate-limited; visitor's key rejected | The page asks for the visitor's own key; a failed demo key is parked so later runs ask up front with no model call. A failing visitor key is reported as theirs, not the demo's. |
| Run | Connection drops mid-run; a run that keeps reading | The server keeps going and saves the guide; the page checks for it every 10 seconds for 4 minutes and opens it. Research stops at a spending cap; the writer streams progress so the connection never sits idle. |
| Providers | Google AI Studio key (`AIza…`), bad Google key, used-up Gemini quota | Runs on Gemini with Google Search; a bad key or quota is a clear key error, tested against a local stand-in for Google. |
| Storage | KV down or not configured | Falls back to disk and in-memory counters; on the hosted demo, live guides show a note to download the Markdown or PDF, since their link isn't permanent. |
| Safety | `fetch_page` pointed at localhost, cloud metadata or `file://` | Blocked by the SSRF guard. |
| Evidence | Fake refs, broken sources, templated probe URLs, a quote that isn't on its page, a paraphrased quote | Refs are dropped and labels downgraded; templated URLs are "not probed"; a missing quote makes the fact unconfirmed; a quote with a dropped word still matches, a paraphrase doesn't. |
| Hand-researched guides | A quote that isn't on its page, a ref to a source that doesn't exist, a broken link | Every stored hand-researched guide is tested: all quotes found, all sources reachable and backing a quote, every ref real, no label downgraded, and the app is BYO on Composio. |
| Reading first | Developer home only links to a docs index, product on .app/.io, product URL with a path, off-domain links, a hanging site | One docs level deeper; other TLDs tried; `zoho.com/crm` searches `/crm/developer/`; off-domain links never read; a 20-second limit. Same seeded pages and quote checks on a Google key (tested). |

Not covered by automated tests: real provider behaviour (only a live run shows it), visual layout (checked by hand at desktop and mobile widths), and Vercel's own runtime limits.

## 8. Known limits and next steps

- **Path to 100:** the same pipeline runs in batch (`npm run build:library`). Prioritize the 275 BYO toolkits by usage, add a weekly re-run, and use a diff alert when a provider's policy text changes. Freshness is the real moat.
- **Deeper "attempt the setup":** with a sandbox account per provider, the agent could create a test app (for example via Slack manifests or GitHub app manifests), run a real OAuth round-trip, and record the actual consent screen.
- **Calibration:** keep a small set of developer-verified ratings as an eval set for the rubric. Add community signals ("it took us 19 days") as a separate evidence class.
- **Library calibration:** 12 of the 16 library guides (all but Pipedrive and the three hand-researched ones) were generated before the final rubric wording (minimum-path scoring, nominal fees, verification waits). They were corrected by the recorded editorial pass rather than regenerated, because the API credits ran out. Spotify and Workday were planned but not generated for the same reason.
- **Hosted storage (a deliberate choice):** the hosted demo has no database, to keep the submission to one service and no extra credentials. A live-generated guide is shown in full to the person who ran it, who can copy its link, Markdown or PDF to share it. The link itself isn't permanent: Vercel keeps the guide only on the function's temporary disk, so it can disappear after a cold start, and the page says so. The 16 library guides are always available. Persistence is built in, though: set `KV_REST_API_URL`/`KV_REST_API_TOKEN` (Vercel KV or Upstash) and live guides and their links survive cold starts, with no code change. A production version would add a review queue before live guides join the library.
- **Demo limits:** runs on the server's key get a per-IP hourly limit and a global daily cap (counted in KV when configured, otherwise per instance). Runs on a visitor's own key get a looser per-IP limit. Concurrency is capped. There's no auth.
- **Probes on templated URLs:** per-tenant URLs such as `https://{shop}.myshopify.com/...` can't be tested without a real customer instance, so they are marked *not probed* and can't back a "tested" claim. Microsoft's `{tenant}` is probed at the documented multi-tenant value `common`.

## Files

```
server.js              HTTP server + Vercel entry: API, streamed live generation, SPA shell
lib/agent.js           Research → Test → Write → Score pipeline + prompts
lib/llm.js             Chat Completions client for OpenAI, OpenRouter or Google Gemini (key per run)
lib/claude.js          Claude provider (Anthropic SDK): research loop (web search + fetch_page), JSON writer
lib/store.js           Guide storage (Vercel KV / Upstash, else disk) and spend counters
lib/schema.js          Strict JSON schemas (research findings, guide)
lib/tools.js           fetch_page tool, SSRF guard, OAuth probes, link checker
lib/score.js           Deterministic rubric, evidence integrity, confidence
lib/seed.js            Reads official OAuth pages before the model runs (any provider)
lib/evidence.js        Quote check: is each fact's quote on the page it cites?
lib/eval.js            Answer-key comparison against library guides (scripts/eval.js)
lib/catalog.js         Composio OAuth catalog lookup (data/composio-oauth-toolkits.json)
lib/markdown.js        Markdown export
scripts/               build-library.js (batch), editorial.js (recorded human review), normalize-library.js, bundle-data.js,
                       manual-guide.js (hand-researched drafts → checked guides, no model), eval.js (answer-key runs)
lib/data.generated.js  Bundled library + catalog for serverless hosts (generated)
public/                Vanilla JS front-end (no build step)
data/guides/*.json     The library
data/manual/*.json     Hand-researched drafts: facts with exact quotes, plus the guide
```

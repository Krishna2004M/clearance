import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Minimal .env loader (no dependencies). Real env vars win over the file.
// CLEARANCE_NO_DOTENV=1 skips it (tests must never pick up a real key).
const envFile = path.join(ROOT, '.env');
if (!process.env.CLEARANCE_NO_DOTENV && fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const onVercel = !!process.env.VERCEL;

// Optional server-side key, so visitors can run the agent without one of their own.
// Anthropic wins if several are set.
function serverLlm() {
  if (process.env.ANTHROPIC_API_KEY) return { provider: 'anthropic', apiKey: process.env.ANTHROPIC_API_KEY };
  if (process.env.OPENROUTER_API_KEY) return { provider: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', apiKey: process.env.OPENROUTER_API_KEY };
  if (process.env.OPENAI_API_KEY) return { provider: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: process.env.OPENAI_API_KEY };
  return null;
}

export const config = {
  port: Number(process.env.PORT || 3344),
  llm: serverLlm(),
  claudeModel: process.env.CLAUDE_MODEL || 'claude-opus-5-5',
  // Spend guards for runs on the server's key (a visitor's own key only gets the per-IP limit).
  serverRunsPerDay: Number(process.env.SERVER_RUNS_PER_DAY || 25),
  serverRunsPerIpHour: Number(process.env.SERVER_RUNS_PER_IP_HOUR || 3),
  // Model ids use OpenRouter naming; the "openai/" prefix is stripped for direct OpenAI use.
  researchModel: process.env.RESEARCH_MODEL || 'openai/gpt-5.5',
  writerModel: process.env.WRITER_MODEL || 'openai/gpt-5.5',
  // Web search: OpenRouter web plugin on a small model, or OpenAI's search model.
  searchModel: { openrouter: process.env.SEARCH_MODEL || 'openai/gpt-5.4-mini', openai: process.env.OPENAI_SEARCH_MODEL || 'gpt-5-search-api' },
  webSearch: process.env.WEB_SEARCH || 'on',
  onVercel,
  // Library guides ship read-only; live-generated guides go to a writable dir (/tmp on Vercel).
  libraryDir: path.join(ROOT, 'data', 'guides'),
  generatedDir: process.env.GENERATED_DIR || (onVercel ? '/tmp/clearance-guides' : path.join(ROOT, 'data', 'guides')),
  maxConcurrentGenerations: Number(process.env.MAX_CONCURRENT || 3),
  guidesDir: path.join(ROOT, 'data', 'guides'),
};

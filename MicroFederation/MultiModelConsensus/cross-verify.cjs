'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const normalizeBase = value => /^https?:\/\//i.test(value) ? value : "http://" + value;
const DEFAULTS = Object.freeze({
  ollama: normalizeBase(process.env.OLLAMA_HOST || '127.0.0.1:11434'),
  gateway: normalizeBase(process.env.HEAVENZFIRE_INFERENCE_URL || '127.0.0.1:11820'),
  reserveMb: Number(process.env.HF_CONSENSUS_RESERVE_MB || 384),
  timeoutMs: Number(process.env.HF_CONSENSUS_TIMEOUT_MS || 120000),
  context: 768,
  outputTokens: 128
});
const CATALOG = Object.freeze([
  { id: 'qwen-local', model: 'heavenzfire-qwen-0.5b', family: 'qwen2', transport: 'openai', base: 'gateway', weightAlreadyLoaded: true },
  { id: 'llama32-1b', model: 'llama3.2:1b', family: 'llama', transport: 'ollama', base: 'ollama', weightAlreadyLoaded: false },
  { id: 'gemma3-4b', model: 'gemma3:latest', family: 'gemma3', transport: 'ollama', base: 'ollama', weightAlreadyLoaded: false }
]);
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const clean = value => String(value || '').replace(/\s+/g, ' ').trim();

async function fetchJson(url, options = {}, timeoutMs = DEFAULTS.timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const body = await response.text();
    let parsed;
    try { parsed = body ? JSON.parse(body) : {}; } catch { parsed = { raw: body.slice(0, 2000) }; }
    if (!response.ok) throw new Error(`HTTP ${response.status} ${url}: ${JSON.stringify(parsed).slice(0, 1000)}`);
    return parsed;
  } finally { clearTimeout(timer); }
}

function extractCanonical(text, options = {}) {
  const value = clean(text);
  if (options.expected !== undefined) {
    const expected = clean(options.expected);
    return value.includes(expected) ? expected : null;
  }
  if (options.pattern) {
    const match = new RegExp(options.pattern, 'i').exec(value);
    return match ? clean(match[1] === undefined ? match[0] : match[1]) : null;
  }
  return value.toLowerCase();
}

function computeConsensus(responses, quorum = 2) {
  const responded = responses.filter(r => r.status === 'ok');
  const valid = responded.filter(r => r.canonical !== null && r.canonical !== undefined);
  const families = new Set(responded.map(r => r.family));
  const buckets = new Map();
  for (const r of valid) {
    const key = String(r.canonical).toLowerCase();
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(r);
  }
  const ranked = [...buckets.entries()].sort((a, b) => b[1].length - a[1].length);
  const winner = ranked[0];
  const distinctWinnerFamilies = winner ? new Set(winner[1].map(r => r.family)).size : 0;
  const accepted = !!winner && distinctWinnerFamilies >= quorum && families.size >= quorum;
  return {
    status: accepted ? 'consensus' : 'insufficient_independent_agreement',
    quorum,
    independentFamiliesResponded: families.size,
    winningFamilies: distinctWinnerFamilies,
    answer: accepted ? winner[1][0].canonical : null,
    votes: accepted ? winner[1].map(r => ({ model: r.model, family: r.family })) : [],
    disagreementCount: valid.length - (winner ? winner[1].length : 0),
    unmatchedResponses: responded.length - valid.length
  };
}

async function ollamaCatalog(base) {
  const tags = await fetchJson(`${base}/api/tags`, {}, 10000);
  return Array.isArray(tags.models) ? tags.models : [];
}

async function runOne(def, prompt, options) {
  const started = Date.now();
  try {
    let answer;
    if (def.transport === 'openai') {
      const payload = { model: def.model, messages: [{ role: 'user', content: prompt }], temperature: 0, max_tokens: DEFAULTS.outputTokens };
      const result = await fetchJson(`${options.gateway}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) }, options.timeoutMs);
      answer = result.choices?.[0]?.message?.content;
    } else {
      const payload = { model: def.model, messages: [{ role: 'user', content: prompt }], stream: false, keep_alive: 0, options: { temperature: 0, num_ctx: DEFAULTS.context, num_predict: DEFAULTS.outputTokens } };
      const result = await fetchJson(`${options.ollama}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) }, options.timeoutMs);
      answer = result.message?.content;
    }
    if (typeof answer !== 'string' || !answer.trim()) throw new Error('model returned an empty response');
    return { id: def.id, model: def.model, family: def.family, status: 'ok', response: clean(answer), responseHash: sha256(answer), canonical: extractCanonical(answer, options), elapsedMs: Date.now() - started };
  } catch (error) {
    return { id: def.id, model: def.model, family: def.family, status: 'error', error: String(error.message || error).slice(0, 1000), elapsedMs: Date.now() - started, canonical: null };
  }
}

async function runCrossVerification(prompt, config = {}) {
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('prompt is required');
  const options = { ...DEFAULTS, ...config };
  const tags = await ollamaCatalog(options.ollama);
  const byName = new Map(tags.map(x => [x.name, x]));
  const freeMb = Math.floor(os.freemem() / 1048576);
  const responses = [];
  const skipped = [];
  const seenFamilies = new Set();

  for (const def of CATALOG) {
    if (seenFamilies.has(def.family)) {
      skipped.push({ id: def.id, model: def.model, reason: 'duplicate_model_family' });
      continue;
    }
    if (def.transport === 'ollama') {
      const modelInfo = byName.get(def.model);
      if (!modelInfo) { skipped.push({ id: def.id, model: def.model, reason: 'model_not_installed' }); continue; }
      const estimatedMb = Math.ceil((modelInfo.size || 0) / 1048576 * 1.15);
      const requiredMb = estimatedMb + options.reserveMb;
      const currentFreeMb = Math.floor(os.freemem() / 1048576);
      if (currentFreeMb < requiredMb) {
        skipped.push({ id: def.id, model: def.model, reason: 'memory_reserve_guard', freeMb: currentFreeMb, estimatedModelMb: estimatedMb, reserveMb: options.reserveMb });
        continue;
      }
    }
    seenFamilies.add(def.family);
    const result = await runOne(def, prompt, options);
    responses.push(result);
  }

  const consensus = computeConsensus(responses, config.quorum || 2);
  return {
    schema: 'heavenzfire.multimodel-consensus.v1',
    runId: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    promptHash: sha256(prompt),
    prompt,
    resourceSnapshot: { freeMemoryMbAtStart: freeMb, reserveMb: options.reserveMb },
    responses,
    skipped,
    consensus,
    limitations: ['Model agreement is not proof of truth.', 'Only distinct model families count toward quorum.', 'A skipped, failed, or duplicate-family model contributes no vote.', 'Generic text consensus requires exact normalized response agreement unless an answer pattern or expected value is supplied.']
  };
}

async function writeEvidence(result, directory) {
  await fs.mkdir(directory, { recursive: true });
  const jsonPath = path.join(directory, `${result.runId}.json`);
  const ledgerPath = path.join(directory, 'runs.jsonl');
  const json = JSON.stringify(result, null, 2) + '\n';
  await fs.writeFile(jsonPath, json, { flag: 'wx' });
  const handle = await fs.open(ledgerPath, 'a');
  try { await handle.writeFile(JSON.stringify({ runId: result.runId, createdAt: result.createdAt, promptHash: result.promptHash, responseFamilies: result.responses.filter(x => x.status === 'ok').map(x => x.family), consensus: result.consensus.status, report: path.basename(jsonPath) } ) + '\n'); await handle.sync(); }
  finally { await handle.close(); }
  return { jsonPath, ledgerPath, reportHash: sha256(json) };
}

module.exports = { CATALOG, computeConsensus, extractCanonical, runCrossVerification, writeEvidence };

if (require.main === module) {
  (async () => {
    const args = process.argv.slice(2);
    const prompt = args[0];
    if (!prompt) { console.error('Usage: node cross-verify.cjs "prompt" [--expected=value] [--pattern=regex]'); process.exitCode = 2; return; }
    const config = {};
    for (const arg of args.slice(1)) {
      if (arg.startsWith('--expected=')) config.expected = arg.slice(11);
      if (arg.startsWith('--pattern=')) config.pattern = arg.slice(10);
    }
    const result = await runCrossVerification(prompt, config);
    const evidenceDir = path.join(__dirname, 'evidence');
    const evidence = await writeEvidence(result, evidenceDir);
    console.log(JSON.stringify({ ...result, evidence }, null, 2));
    if (result.consensus.status !== 'consensus') process.exitCode = 3;
  })().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
}
/** Dependency-free PromptDistill client for Node.js 22+. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const BASE_URL = 'https://promptdistill.app';
const DEFAULT_TIMEOUT_MS = 300_000;
const FEATURES = new Set(['variants', 'hierarchical', 'requirements', 'input-safety',
  'guided-examples', 'reference-examples', 'visual-structure']);
const FIELDS = new Set(['brief', 'context', 'role', 'contentType', 'targetModel', 'features']);

export class PromptDistillError extends Error {
  constructor(message, { code, status = null, retryAfter = null }) {
    super(message);
    this.name = 'PromptDistillError';
    this.code = code;
    this.status = status;
    this.retryAfter = retryAfter;
  }
  get retryable() { return [429, 500, 503].includes(this.status); }
}

function fileKey() {
  let text;
  try { text = readFileSync('.env', 'utf8').replace(/^\uFEFF/, ''); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
  for (let line of text.split(/\r?\n/)) {
    line = line.trim().replace(/^export\s+/, '');
    const separator = line.indexOf('=');
    if (separator < 0 || line.slice(0, separator).trim() !== 'PROMPTDISTILL_API_KEY') continue;
    const value = line.slice(separator + 1).trim();
    if (/^["']/.test(value)) {
      if (value.length < 2 || value.at(-1) !== value[0]) {
        throw new TypeError('Close the quotes around PROMPTDISTILL_API_KEY in .env.');
      }
      return value.slice(1, -1);
    }
    return value.split(' #', 1)[0].trim();
  }
  return undefined;
}

function retryAfter(value) {
  if (value === null) return null;
  const seconds = Number(value);
  if (value.trim() !== '' && Number.isFinite(seconds)) return Math.max(0, seconds);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, (date - Date.now()) / 1000) : null;
}

function payload(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new TypeError('The request must be an object.');
  }
  const unknown = Object.keys(request).filter(key => !FIELDS.has(key));
  if (unknown.length) throw new TypeError(`Unknown request fields: ${unknown.sort().join(', ')}`);
  if (!Object.hasOwn(request, 'brief') || typeof request.brief !== 'string' || !request.brief.trim()) throw new TypeError('brief must be a non-empty string.');
  for (const field of ['context', 'role', 'contentType', 'targetModel']) {
    if (field in request && typeof request[field] !== 'string') throw new TypeError(`${field} must be a string.`);
  }
  if ('role' in request && !['creator', 'developer', 'business', 'general'].includes(request.role)) {
    throw new TypeError('role must be creator, developer, business or general.');
  }
  if ('contentType' in request && !['text', 'image'].includes(request.contentType)) {
    throw new TypeError('contentType must be text or image.');
  }
  if ('features' in request && (!Array.isArray(request.features) || Array.from(request.features).some(f => !FEATURES.has(f)))) {
    throw new TypeError('features must be an array of supported feature labels.');
  }
  return JSON.stringify({ ...request });
}

export class PromptDistill {
  #key;
  #endpoint;
  #timeoutMs;
  #maxRetries;

  constructor({ apiKey, baseUrl = BASE_URL, timeoutMs = DEFAULT_TIMEOUT_MS, maxRetries = 0 } = {}) {
    const key = apiKey ?? process.env.PROMPTDISTILL_API_KEY ?? fileKey();
    if (typeof key !== 'string' || !key.trim() || key.trim() === 'replace-with-your-api-key') {
      throw new TypeError('Set PROMPTDISTILL_API_KEY in .env, the environment or apiKey.');
    }
    if (/[^\x21-\x7e]/.test(key.trim())) throw new TypeError('Use the raw API key without the Bearer prefix or whitespace.');
    const url = new URL(baseUrl);
    const localHttp = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if ((url.protocol !== 'https:' && !localHttp) || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
      throw new TypeError('baseUrl must be an HTTPS origin (HTTP is allowed for loopback tests).');
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
      throw new TypeError('timeoutMs must be a positive integer no larger than 2147483647.');
    }
    if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 3) {
      throw new TypeError('maxRetries must be an integer from 0 to 3.');
    }
    this.#key = key.trim();
    this.#endpoint = new URL('/v1/prompts', url).href;
    this.#timeoutMs = timeoutMs;
    this.#maxRetries = maxRetries;
  }

  async create(request) {
    const body = payload(request);
    for (let attempt = 0; ; attempt++) {
      try { return await this.#send(body); }
      catch (error) {
        if (!(error instanceof PromptDistillError) || !error.retryable || attempt >= this.#maxRetries) throw error;
        const delay = error.retryAfter ?? (0.5 * 2 ** attempt + Math.random() * 0.25);
        if (delay > 30) throw error;
        await sleep(delay * 1000);
      }
    }
  }

  async #send(body) {
    const signal = AbortSignal.timeout(this.#timeoutMs);
    let response, raw;
    try {
      response = await fetch(this.#endpoint, {
        method: 'POST', redirect: 'manual', signal,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${this.#key}` },
        body,
      });
      raw = await response.text();
    } catch {
      const timedOut = signal.aborted;
      throw new PromptDistillError(timedOut ? 'PromptDistill request timed out.' : 'Could not complete the PromptDistill request.',
        { code: timedOut ? 'timeout' : 'network_error' });
    }
    let result;
    try { result = JSON.parse(raw); } catch { result = undefined; }
    if (!response.ok) {
      const detail = result?.error;
      throw new PromptDistillError(typeof detail?.message === 'string' ? detail.message : `PromptDistill returned HTTP ${response.status}.`, {
        code: typeof detail?.code === 'string' ? detail.code : (response.status >= 300 && response.status < 400 ? 'redirect_not_allowed' : 'http_error'),
        status: response.status, retryAfter: retryAfter(response.headers.get('retry-after')),
      });
    }
    const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
    if (!object(result) || typeof result.prompt !== 'string' || typeof result.yaml !== 'string'
      || !object(result.sections) || !Array.isArray(result.variables) || !object(result.targetStyle)) {
      throw new PromptDistillError('PromptDistill returned invalid JSON or missing required response fields.',
        { code: 'invalid_response', status: response.status });
    }
    return result;
  }
}

function loading(enabled) {
  const stream = process.stderr;
  if (!enabled || !stream.isTTY) return () => {};
  const started = performance.now();
  let frame = 0, width = 0;
  const draw = () => {
    const elapsed = (performance.now() - started) / 1000;
    const label = elapsed < 20 ? 'Generating prompt' : 'Still generating';
    const text = `${'|/-\\'[frame++ % 4]} ${label}... ${elapsed.toFixed(0)}s`;
    stream.write('\r' + text.padEnd(width));
    width = Math.max(width, text.length);
  };
  draw();
  const timer = setInterval(draw, 100);
  let stopped = false;
  return success => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    const elapsed = ((performance.now() - started) / 1000).toFixed(1);
    stream.write('\r' + ' '.repeat(width) + '\r' + `${success ? 'Done' : 'Request stopped'} in ${elapsed}s\n`);
  };
}

function valueFlag(args, name, fallback) {
  const index = args.indexOf(name);
  if (index < 0) return fallback;
  if (!args[index + 1] || args[index + 1].startsWith('--')) throw new TypeError(`${name} requires a value.`);
  const value = args[index + 1];
  args.splice(index, 2);
  return value;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help')) {
    console.log('node javascript/promptdistill.mjs "Your brief" [--prompt-only]\nnode javascript/promptdistill.mjs --request examples/request.json [--prompt-only]\n--timeout SECONDS sets the request deadline (default: 300).\n--no-progress disables the terminal loading indicator.\n--base-url ORIGIN overrides the API origin for testing.');
    return;
  }
  const baseUrl = valueFlag(args, '--base-url', BASE_URL);
  const seconds = Number(valueFlag(args, '--timeout', String(DEFAULT_TIMEOUT_MS / 1000)));
  if (!Number.isFinite(seconds) || seconds <= 0) throw new TypeError('--timeout must be a positive finite number of seconds.');
  const promptOnly = args.includes('--prompt-only');
  const noProgress = args.includes('--no-progress');
  const inputs = args.filter(arg => arg !== '--prompt-only' && arg !== '--no-progress');
  let request;
  if (inputs.length === 2 && inputs[0] === '--request') {
    request = JSON.parse(readFileSync(inputs[1], 'utf8').replace(/^\uFEFF/, ''));
  } else if (inputs.length === 1 && !inputs[0].startsWith('--')) {
    request = { brief: inputs[0] };
  } else {
    throw new TypeError('Provide either a quoted brief or --request FILE. Use --help for usage.');
  }
  const client = new PromptDistill({ baseUrl, timeoutMs: Math.ceil(seconds * 1000) });
  const stop = loading(!noProgress);
  const cancel = () => { stop(false); process.exit(130); };
  process.once('SIGINT', cancel);
  let result, success = false;
  try {
    result = await client.create(request);
    success = true;
  } finally {
    stop(success);
    process.removeListener('SIGINT', cancel);
  }
  console.log(promptOnly ? result.prompt : JSON.stringify(result, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error instanceof PromptDistillError ? `${error.code}: ${error.message}` : error.message);
    process.exitCode = error instanceof PromptDistillError ? 1 : 2;
  });
}

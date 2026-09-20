import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { PromptDistill, PromptDistillError } from '../javascript/promptdistill.mjs';

const contract = JSON.parse(readFileSync(new URL('./contract.json', import.meta.url), 'utf8'));

function removeTemporaryDirectory(directory) {
  const target = resolve(directory);
  assert.ok(target.startsWith(resolve(tmpdir()) + sep));
  assert.match(target.slice(target.lastIndexOf(sep) + 1), /^promptdistill-(test|cli-test)-/);
  rmSync(target, { recursive: true, force: true });
}

async function withServer(responses, run) {
  const calls = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ path: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
    const item = responses[Math.min(calls.length - 1, responses.length - 1)];
    if (item.disconnect) { req.socket.destroy(); return; }
    const data = Object.hasOwn(item, 'body') ? item.body : contract.response;
    const raw = typeof data === 'string' ? data : JSON.stringify(data);
    res.writeHead(item.status ?? 200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw), ...item.headers });
    res.flushHeaders();
    if (item.delay) await new Promise(resolve => setTimeout(resolve, item.delay));
    res.end(raw);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try { return await run(`http://127.0.0.1:${server.address().port}`, calls); }
  finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

const client = (origin, options = {}) => new PromptDistill({ apiKey: 'test-secret', baseUrl: origin, ...options });

test('full request, Bearer header and complete response survive the round trip', async () => {
  await withServer([{}], async (origin, calls) => {
    const result = await client(origin).create(contract.request);
    assert.deepEqual(result, contract.response);
    assert.equal(calls[0].path, '/v1/prompts');
    assert.deepEqual(calls[0].body, contract.request);
    assert.equal(calls[0].headers.authorization, 'Bearer test-secret');
    assert.equal(calls[0].headers['content-type'], 'application/json');
  });
});

test('omitted options are left to the service', async () => {
  await withServer([{}], async (origin, calls) => {
    await client(origin).create({ brief: 'A brief' });
    assert.deepEqual(calls[0].body, { brief: 'A brief' });
  });
});

test('documented HTTP errors preserve status and code without default retries', async () => {
  for (const [status, code] of Object.entries(contract.errors)) {
    await withServer([{ status: Number(status), body: { error: { code, message: 'Example failure' } } }], async (origin, calls) => {
      await assert.rejects(client(origin).create({ brief: 'A brief' }), error => {
        assert.ok(error instanceof PromptDistillError);
        assert.equal(error.status, Number(status));
        assert.equal(error.code, code);
        assert.equal(error.message, 'Example failure');
        return true;
      });
      assert.equal(calls.length, 1);
    });
  }
});

test('opt-in retries handle 429, 500 and 503', async () => {
  for (const status of [429, 500, 503]) {
    await withServer([{ status, headers: { 'Retry-After': '0' } }, {}], async (origin, calls) => {
      const result = await client(origin, { maxRetries: 1 }).create({ brief: 'A brief' });
      assert.equal(result.prompt, contract.response.prompt);
      assert.equal(calls.length, 2);
      assert.deepEqual(calls[0].body, calls[1].body);
    });
  }
});

test('retry limits and non-retryable HTTP failures are respected', async () => {
  for (const [status, count] of [[503, 2], [400, 1], [401, 1], [405, 1], [502, 1]]) {
    await withServer([{ status, headers: { 'Retry-After': '0' } }], async (origin, calls) => {
      await assert.rejects(client(origin, { maxRetries: 1 }).create({ brief: 'A brief' }), PromptDistillError);
      assert.equal(calls.length, count);
    });
  }
});

test('long Retry-After values, including HTTP dates, are exposed without early retries', async () => {
  for (const value of ['120', new Date(Date.now() + 120_000).toUTCString()]) {
    await withServer([{ status: 429, headers: { 'Retry-After': value } }], async (origin, calls) => {
      await assert.rejects(client(origin, { maxRetries: 1 }).create({ brief: 'A brief' }), error => {
        assert.ok(error.retryAfter > 100);
        return true;
      });
      assert.equal(calls.length, 1);
    });
  }
});

test('backoff applies when Retry-After is absent', async () => {
  await withServer([{ status: 503 }, {}], async (origin, calls) => {
    const start = performance.now();
    await client(origin, { maxRetries: 1 }).create({ brief: 'A brief' });
    assert.ok(performance.now() - start >= 450);
    assert.equal(calls.length, 2);
  });
});

test('non-JSON errors keep their HTTP status', async () => {
  await withServer([{ status: 401, body: '<html>Unauthorized</html>' }], async origin => {
    await assert.rejects(client(origin).create({ brief: 'A brief' }), error => {
      assert.equal(error.status, 401);
      assert.equal(error.code, 'http_error');
      return true;
    });
  });
});

test('malformed successes are rejected without retry', async () => {
  for (const body of ['not JSON', [], null, { prompt: 'Incomplete' }]) {
    await withServer([{ body }], async (origin, calls) => {
      await assert.rejects(client(origin, { maxRetries: 3 }).create({ brief: 'A brief' }), { code: 'invalid_response' });
      assert.equal(calls.length, 1);
    });
  }
});

test('the deadline includes response-body reading and is not retried', async () => {
  await withServer([{ delay: 150 }], async (origin, calls) => {
    await assert.rejects(client(origin, { timeoutMs: 30, maxRetries: 3 }).create({ brief: 'A brief' }), { code: 'timeout' });
    assert.equal(calls.length, 1);
  });
});

test('connection failures are not retried', async () => {
  await withServer([{ disconnect: true }], async (origin, calls) => {
    await assert.rejects(client(origin, { maxRetries: 3 }).create({ brief: 'A brief' }), { code: 'network_error' });
    assert.equal(calls.length, 1);
  });
});

test('redirects never receive the API key at their destination', async () => {
  await withServer([{}], async (destination, leaked) => {
    for (const status of [301, 302, 303, 307, 308]) {
      await withServer([{ status, headers: { Location: destination + '/capture' } }], async (origin, calls) => {
        await assert.rejects(client(origin).create({ brief: 'A brief' }), { code: 'redirect_not_allowed' });
        assert.equal(calls.length, 1);
      });
    }
    assert.deepEqual(leaked, []);
  });
});

test('invalid requests fail before network access', async () => {
  const invalid = [null, [], { brief: '' }, { brief: 1 }, { brief: 'ok', context: null },
    { brief: 'ok', role: 'invalid' }, { brief: 'ok', contentType: 'video' },
    { brief: 'ok', features: ['unknown'] }, { brief: 'ok', features: 'variants' },
    { brief: 'ok', features: new Array(1) }, { brief: 'ok', content_type: 'text' },
    Object.create({ brief: 'Inherited' })];
  await withServer([{}], async (origin, calls) => {
    for (const request of invalid) await assert.rejects(client(origin).create(request), TypeError);
    assert.deepEqual(calls, []);
  });
});

test('invalid constructor settings and keys are rejected', () => {
  for (const options of [{ timeoutMs: 0 }, { timeoutMs: NaN }, { timeoutMs: 1.5 }, { timeoutMs: 2 ** 32 },
    { maxRetries: -1 }, { maxRetries: 4 }, { maxRetries: true }, { baseUrl: 'http://example.com' },
    { baseUrl: 'https://example.com/v1' }, { baseUrl: 'https://user:pass@example.com' },
    { baseUrl: 'https://example.com?x=1' }]) {
    assert.throws(() => new PromptDistill({ apiKey: 'test-secret', ...options }), TypeError);
  }
  for (const apiKey of ['', 'replace-with-your-api-key', 'Bearer test-secret', 'test\r\nkey']) {
    assert.throws(() => new PromptDistill({ apiKey }), TypeError);
  }
});

test('explicit key overrides environment, which overrides the working-directory .env', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'promptdistill-test-'));
  const previous = process.cwd();
  const previousKey = process.env.PROMPTDISTILL_API_KEY;
  try {
    process.chdir(directory);
    delete process.env.PROMPTDISTILL_API_KEY;
    writeFileSync('.env', '\uFEFF# Config\nexport PROMPTDISTILL_API_KEY="file-key"\n');
    await withServer([{}], async (origin, calls) => {
      await new PromptDistill({ baseUrl: origin }).create({ brief: 'First' });
      process.env.PROMPTDISTILL_API_KEY = 'env-key';
      await new PromptDistill({ baseUrl: origin }).create({ brief: 'Second' });
      await new PromptDistill({ apiKey: 'explicit-key', baseUrl: origin }).create({ brief: 'Third' });
      assert.deepEqual(calls.map(c => c.headers.authorization), ['Bearer file-key', 'Bearer env-key', 'Bearer explicit-key']);
    });
    delete process.env.PROMPTDISTILL_API_KEY;
    writeFileSync('.env', 'PROMPTDISTILL_API_KEY=unquoted-key # comment\n');
    assert.equal(JSON.stringify(new PromptDistill()), '{}');
  } finally {
    process.chdir(previous);
    if (previousKey === undefined) delete process.env.PROMPTDISTILL_API_KEY;
    else process.env.PROMPTDISTILL_API_KEY = previousKey;
    removeTemporaryDirectory(directory);
  }
});

test('CLI help and missing-key failure do not call production', () => {
  const directory = mkdtempSync(join(tmpdir(), 'promptdistill-cli-test-'));
  try {
    const script = fileURLToPath(new URL('../javascript/promptdistill.mjs', import.meta.url));
    const env = { ...process.env };
    delete env.PROMPTDISTILL_API_KEY;
    let result = spawnSync(process.execPath, [script, '--help'], { cwd: directory, env });
    assert.equal(result.status, 0);
    result = spawnSync(process.execPath, [script, 'A brief'], { cwd: directory, env });
    assert.equal(result.status, 2);
    assert.match(result.stderr.toString(), /Set PROMPTDISTILL_API_KEY/);
    assert.equal(result.stdout.length, 0);
  } finally { removeTemporaryDirectory(directory); }
});

test('CLI reads the .env key and JSON request and emits the complete Unicode response', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'promptdistill-cli-test-'));
  try {
    writeFileSync(join(directory, '.env'), 'PROMPTDISTILL_API_KEY=cli-test-key\n');
    const request = join(directory, 'request.json');
    writeFileSync(request, JSON.stringify(contract.request));
    const script = fileURLToPath(new URL('../javascript/promptdistill.mjs', import.meta.url));
    const env = { ...process.env };
    delete env.PROMPTDISTILL_API_KEY;
    const run = promisify(execFile);
    await withServer([{}], async (origin, calls) => {
      let result = await run(process.execPath, [script, '--base-url', origin, '--request', request], { cwd: directory, env });
      assert.deepEqual(JSON.parse(result.stdout), contract.response);
      assert.equal(result.stderr, '');
      result = await run(process.execPath, [script, '--base-url', origin, 'A brief', '--prompt-only'], { cwd: directory, env });
      assert.equal(result.stdout.trim(), contract.response.prompt);
      assert.equal(result.stderr, '');
      assert.deepEqual(calls[0].body, contract.request);
      assert.equal(calls[0].headers.authorization, 'Bearer cli-test-key');
    });
  } finally { removeTemporaryDirectory(directory); }
});

test('terminal animation stays on stderr and --no-progress suppresses it', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'promptdistill-cli-test-'));
  try {
    const preload = join(directory, 'terminal.mjs');
    writeFileSync(preload, 'process.stderr.isTTY = true;');
    const script = fileURLToPath(new URL('../javascript/promptdistill.mjs', import.meta.url));
    const env = { ...process.env, PROMPTDISTILL_API_KEY: 'test-key' };
    const run = promisify(execFile);
    await withServer([{ delay: 250 }], async origin => {
      let result = await run(process.execPath, ['--import', pathToFileURL(preload).href, script, '--base-url', origin, 'A brief'], { cwd: directory, env });
      assert.deepEqual(JSON.parse(result.stdout), contract.response);
      assert.ok((result.stderr.match(/Generating prompt/g) ?? []).length >= 2);
      assert.match(result.stderr, /Done in \d+\.\ds\n$/);
      result = await run(process.execPath, ['--import', pathToFileURL(preload).href, script, '--base-url', origin, '--no-progress', 'A brief'], { cwd: directory, env });
      assert.deepEqual(JSON.parse(result.stdout), contract.response);
      assert.equal(result.stderr, '');
    });
  } finally { removeTemporaryDirectory(directory); }
});

test('terminal indicator stops on an API error without printing success', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'promptdistill-cli-test-'));
  try {
    const preload = join(directory, 'terminal.mjs');
    writeFileSync(preload, 'process.stderr.isTTY = true;');
    const script = fileURLToPath(new URL('../javascript/promptdistill.mjs', import.meta.url));
    await withServer([{ status: 401, body: { error: { code: 'unauthorized', message: 'Invalid key' } } }], async origin => {
      await assert.rejects(promisify(execFile)(process.execPath, ['--import', pathToFileURL(preload).href, script, '--base-url', origin, 'A brief'],
        { cwd: directory, env: { ...process.env, PROMPTDISTILL_API_KEY: 'test-key' } }), error => {
        assert.equal(error.code, 1);
        assert.equal(error.stdout, '');
        assert.match(error.stderr, /Request stopped in /);
        assert.match(error.stderr, /unauthorized: Invalid key\n$/);
        assert.doesNotMatch(error.stderr, /Done in /);
        return true;
      });
    });
  } finally { removeTemporaryDirectory(directory); }
});

test('CLI --timeout overrides the long-generation default', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'promptdistill-cli-test-'));
  try {
    const script = fileURLToPath(new URL('../javascript/promptdistill.mjs', import.meta.url));
    await withServer([{ delay: 1000 }], async (origin, calls) => {
      await assert.rejects(promisify(execFile)(process.execPath, [script, '--base-url', origin, '--timeout', '0.3', 'A brief'],
        { cwd: directory, env: { ...process.env, PROMPTDISTILL_API_KEY: 'test-key' } }), error => {
        assert.equal(error.code, 1);
        assert.equal(error.stdout, '');
        assert.match(error.stderr, /timeout:/);
        assert.doesNotMatch(error.stderr, /Generating prompt/);
        return true;
      });
      assert.equal(calls.length, 1);
    });
  } finally { removeTemporaryDirectory(directory); }
});

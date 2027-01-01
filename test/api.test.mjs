/**
 * The two adapters over `lib/service.js`: the HTTP surface and the `remote_cua`
 * tool.
 *
 * `docs/CONTRACT.md` says neither adapter may hold a rule the other lacks, so
 * the same fake service answers both here and the assertions compare what each
 * adapter sends and answers. No port is opened and nothing is spawned: the
 * request and response objects are the minimum `node:http` shapes the handler
 * touches.
 *
 * Run: node --test test/api.test.mjs
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { API_PREFIX, createApi } from '../lib/api.js';
import { defaultSettings, SettingsError } from '../lib/settings.js';
import { createRemoteCuaTool, summarize } from '../lib/tool.js';

/** Settings document the fake service reports, with detection pinned. */
const SETTINGS = defaultSettings({ env: {}, argv: [], execPath: '/opt/node/bin/node' });

/** The authority the browser half would call from. */
const HOST = '127.0.0.1:3080';

/**
 * A minimal `node:http` request carrying an optional body.
 * @param {{ method?: string, url?: string, body?: unknown, raw?: string, headers?: Record<string, string> }} spec - the request.
 * @returns {object} the request double.
 */
function makeReq({ method = 'GET', url = '/', body, raw, headers = {} }) {
  const listeners = new Map();
  const req = {
    method,
    url,
    headers: { host: HOST, ...headers },
    destroyed: false,
    on(event, callback) {
      const list = listeners.get(event) ?? [];
      list.push(callback);
      listeners.set(event, list);
      return req;
    },
    destroy() {
      req.destroyed = true;
    },
  };
  const payload = raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body);
  queueMicrotask(() => {
    if (payload !== undefined) {
      for (const callback of listeners.get('data') ?? []) callback(Buffer.from(payload));
    }
    for (const callback of listeners.get('end') ?? []) callback();
  });
  return req;
}

/**
 * A minimal `node:http` response capturing status, headers and body.
 * @returns {object} the response double.
 */
function makeRes() {
  return {
    status: 0,
    headers: {},
    body: '',
    headersSent: false,
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers ?? {};
      this.headersSent = true;
      return this;
    },
    end(body) {
      this.body = body ?? '';
      return this;
    },
  };
}

/**
 * A service double recording every operation it is asked to perform.
 * @param {Map<string, Error>} [failures] - error to throw per operation.
 * @returns {object} the service.
 */
function fakeService(failures = new Map()) {
  const calls = [];
  const record = (name, payload) => {
    calls.push({ name, payload });
    const failure = failures.get(name);
    if (failure !== undefined) throw failure;
  };

  const gateway = {
    state: 'running',
    host: '127.0.0.1',
    port: 8787,
    url: 'http://127.0.0.1:8787/cua-mcp/mcp',
    healthUrl: 'http://127.0.0.1:8787/healthz',
    serverPath: 'cua-mcp',
    startedAt: 1_700_000_000_000,
    uptimeMs: 12_345,
    error: null,
    warnings: [{ code: 'short-session-timeout', message: 'a short timeout releases the process' }],
    servers: [{ name: 'cua-mcp', url: 'http://127.0.0.1:8787/cua-mcp/mcp' }],
    keySet: true,
    keyHint: '…f3a1',
    supergateway: { version: '4.5.0', source: 'module' },
  };

  const envelope = () => ({
    ok: true,
    gateway: { ...gateway },
    settings: { ...SETTINGS },
    restartRequired: false,
    meta: {
      dshVersion: '0.4.0-rc.1',
      node: 'v24.0.0',
      platform: 'linux',
      dshHome: '/home/me/.dsh',
      dataDir: '/home/me/.dsh/remote-cua',
      defaults: { ...SETTINGS },
      tools: ['cua_get_api_reference'],
    },
    logs: [{ at: 1_700_000_000_000, level: 'info', text: 'listening on http://127.0.0.1:8787/cua-mcp/mcp' }],
  });

  const service = {
    state: async () => {
      record('state');
      return envelope();
    },
    defaults: () => {
      record('defaults');
      return { ...SETTINGS };
    },
    clients: async () => {
      record('clients');
      return { clients: [{ id: 'generic', label: 'Other clients (mcpServers)', language: 'json', config: '{}\n' }] };
    },
    start: async () => {
      record('start');
      return envelope();
    },
    stop: async () => {
      record('stop');
      return envelope();
    },
    restart: async () => {
      record('restart');
      return envelope();
    },
    probe: async () => {
      record('probe');
      return {
        probe: { ok: true, latencyMs: 8, tools: ['cua_run_code'], protocolVersion: '2025-06-18', checkedAt: 1 },
        state: envelope(),
      };
    },
    updateSettings: async (patch) => {
      record('updateSettings', patch);
      return { settings: { ...SETTINGS, ...patch }, restartRequired: true, state: envelope() };
    },
    key: {
      describe: async () => {
        record('key.describe');
        return { keySet: true, keyHint: '…f3a1' };
      },
      set: async (value) => {
        record('key.set', value);
        return { keySet: true, keyHint: '…f3a1', value: value ?? 'fresh-key-value' };
      },
      reveal: async () => {
        record('key.reveal');
        return { keySet: true, keyHint: '…f3a1', value: 'test-key-0123456789' };
      },
      clear: async () => {
        record('key.clear');
        return { keySet: false };
      },
    },
    logs: () => {
      record('logs');
      return envelope().logs;
    },
    clearLogs: () => {
      record('clearLogs');
    },
  };
  return { service, calls };
}

/**
 * Call one route through the real handler.
 * @param {object} options - the request and the service.
 * @returns {Promise<{ status: number, json: any, headers: Record<string, string>, raw: string }>} the answer.
 */
async function call({ service, method = 'GET', path = '/state', body, raw, headers = {} }) {
  const api = createApi({ service, logger: () => {} });
  const res = makeRes();
  const req = makeReq({
    method,
    url: `${API_PREFIX}${path}`,
    body,
    raw,
    headers: {
      ...(body === undefined && raw === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
  });
  await api.handler(req, res);
  let json;
  try {
    json = res.body.length > 0 ? JSON.parse(res.body) : undefined;
  } catch {
    json = undefined;
  }
  return { status: res.status, json, headers: res.headers, raw: res.body };
}

/**
 * Assert one answer is the failure envelope the contract describes.
 * @param {{ status: number, json: any }} answer - the answer.
 * @param {number} status - the expected HTTP status.
 * @param {string} code - the expected machine code.
 * @param {string[]} [extraKeys] - envelope members beside ok/code/error.
 * @returns {void}
 */
function assertFailure(answer, status, code, extraKeys = []) {
  assert.equal(answer.status, status, `expected HTTP ${status}, got ${answer.status} (${answer.raw})`);
  assert.equal(answer.json?.ok, false);
  assert.equal(answer.json?.code, code);
  assert.equal(typeof answer.json?.error, 'string');
  assert.ok(answer.json.error.length > 0, 'a failure must explain itself');
  assert.deepEqual(Object.keys(answer.json).sort(), ['code', 'error', 'ok', ...extraKeys].sort());
}

describe('dsh-remote-cua /remote-cua/api routing', () => {
  it('answers GET /state with the service envelope', async () => {
    const { service, calls } = fakeService();
    const answer = await call({ service, path: '/state' });
    assert.equal(answer.status, 200);
    assert.equal(answer.json.ok, true);
    assert.equal(answer.json.gateway.state, 'running');
    assert.equal(answer.json.gateway.url, 'http://127.0.0.1:8787/cua-mcp/mcp');
    assert.equal(answer.json.settings.port, 8787);
    assert.equal(answer.json.meta.dshVersion, '0.4.0-rc.1');
    assert.equal(Array.isArray(answer.json.logs), true);
    assert.match(answer.headers['content-type'], /^application\/json/u);
    assert.equal(answer.headers['cache-control'], 'no-store');
    assert.deepEqual(calls.map((entry) => entry.name), ['state']);
  });

  it('wraps /defaults and /clients beside their own key', async () => {
    const { service } = fakeService();
    const defaults = await call({ service, path: '/defaults' });
    assert.equal(defaults.status, 200);
    assert.equal(defaults.json.ok, true);
    assert.equal(defaults.json.defaults.port, 8787);

    const clients = await call({ service, path: '/clients' });
    assert.equal(clients.status, 200);
    assert.equal(clients.json.ok, true);
    assert.equal(clients.json.clients.length, 1);
    assert.equal(clients.json.clients[0].language, 'json');
  });

  it('dispatches the lifecycle verbs to their own service methods', async () => {
    for (const [path, name] of [['/start', 'start'], ['/stop', 'stop'], ['/restart', 'restart']]) {
      const { service, calls } = fakeService();
      const answer = await call({ service, method: 'POST', path });
      assert.equal(answer.status, 200, `${path} must answer 200`);
      assert.equal(answer.json.ok, true);
      assert.equal(answer.json.gateway.state, 'running');
      assert.deepEqual(calls.map((entry) => entry.name), [name]);
    }
  });

  it('answers /probe with the probe result and the fresh state', async () => {
    const { service } = fakeService();
    const answer = await call({ service, method: 'POST', path: '/probe' });
    assert.equal(answer.status, 200);
    assert.equal(answer.json.ok, true);
    assert.equal(answer.json.probe.ok, true);
    assert.deepEqual(answer.json.probe.tools, ['cua_run_code']);
    assert.equal(answer.json.state.gateway.state, 'running');
  });

  it('normalizes a settings patch through the service and reports the restart need', async () => {
    const { service, calls } = fakeService();
    const answer = await call({ service, method: 'PUT', path: '/settings', body: { port: 9000 } });
    assert.equal(answer.status, 200);
    assert.equal(answer.json.ok, true);
    assert.equal(answer.json.restartRequired, true);
    assert.equal(answer.json.settings.port, 9000);
    assert.equal(answer.json.state.gateway.state, 'running');
    assert.deepEqual(calls.find((entry) => entry.name === 'updateSettings').payload, { port: 9000 });
  });

  it('stores, reveals and clears the key through its own verbs', async () => {
    const { service } = fakeService();
    const created = await call({ service, method: 'PUT', path: '/key', body: {} });
    assert.equal(created.status, 200);
    assert.equal(created.json.ok, true);
    assert.equal(created.json.keySet, true);
    assert.equal(typeof created.json.keyHint, 'string');

    const revealed = await call({ service, path: '/key' });
    assert.equal(revealed.status, 200);
    assert.equal(revealed.json.value, 'test-key-0123456789');

    const cleared = await call({ service, method: 'DELETE', path: '/key' });
    assert.equal(cleared.status, 200);
    assert.deepEqual(cleared.json, { ok: true, keySet: false });
  });

  it('refuses a key value that is not a string', async () => {
    const { service } = fakeService();
    const answer = await call({ service, method: 'PUT', path: '/key', body: { value: 42 } });
    assertFailure(answer, 400, 'invalid-field', ['params']);
  });

  it('generates a key for a write that has no body at all', async () => {
    // `fetch(url, { method: 'PUT' })` sends neither a body nor a media type, and
    // that is exactly how the page asked for a fresh key. Demanding the header
    // before reading the bytes answered 415 and left the button dead.
    const { service, calls } = fakeService();
    const answer = await call({ service, method: 'PUT', path: '/key' });
    assert.equal(answer.status, 200, answer.raw);
    assert.equal(answer.json.ok, true);
    assert.equal(answer.json.value, 'fresh-key-value', 'the route must ask for a fresh key');
    assert.deepEqual(calls.map((entry) => entry.name), ['key.set']);
    assert.equal(calls[0].payload, undefined, 'no value means "make one", not an empty string');
  });

  it('still refuses a body whose media type is not JSON', async () => {
    // An empty body is an empty document; bytes without the right label are a
    // caller bug, and guessing at them is how a format silently drifts.
    const { service, calls } = fakeService();
    const answer = await call({
      service,
      method: 'PUT',
      path: '/key',
      raw: 'value=hand-typed',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    });
    assertFailure(answer, 415, 'unsupported-media-type');
    assert.deepEqual(calls, [], 'a refused body must not reach the service');
  });

  it('clears the log ring', async () => {
    const { service, calls } = fakeService();
    const answer = await call({ service, method: 'DELETE', path: '/logs' });
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.json, { ok: true });
    assert.deepEqual(calls.map((entry) => entry.name), ['clearLogs']);
  });
});

describe('dsh-remote-cua /remote-cua/api refusals', () => {
  it('refuses a mutation whose body is not JSON with 415', async () => {
    const { service, calls } = fakeService();
    const answer = await call({
      service,
      method: 'PUT',
      path: '/settings',
      raw: 'port=9000',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    });
    assertFailure(answer, 415, 'unsupported-media-type');
    // The body is refused before any rule runs, so nothing was stored.
    assert.deepEqual(calls, []);
  });

  it('refuses a malformed JSON body with 400', async () => {
    const { service } = fakeService();
    const answer = await call({ service, method: 'PUT', path: '/settings', raw: '{ "port": ' });
    assertFailure(answer, 400, 'invalid-json');
  });

  it('refuses a JSON body that is not an object', async () => {
    const { service } = fakeService();
    const answer = await call({ service, method: 'PUT', path: '/settings', body: [1, 2, 3] });
    assertFailure(answer, 400, 'invalid-body');
  });

  it('refuses a body larger than the cap with 413', async () => {
    const { service } = fakeService();
    const oversized = JSON.stringify({ port: 9000, padding: 'x'.repeat(70 * 1024) });
    const answer = await call({ service, method: 'PUT', path: '/settings', raw: oversized });
    assertFailure(answer, 413, 'body-too-large');
  });

  it('fences a cross-origin mutation before the service sees it', async () => {
    const { service, calls } = fakeService();
    const answer = await call({
      service,
      method: 'PUT',
      path: '/settings',
      body: { port: 9000 },
      headers: { origin: 'http://evil.test' },
    });
    assertFailure(answer, 403, 'cross-origin');
    assert.deepEqual(calls, [], 'a fenced request must not reach the service');
  });

  it('fences every mutation, not only the settings form', async () => {
    for (const [method, path] of [['POST', '/start'], ['DELETE', '/key'], ['DELETE', '/logs'], ['POST', '/restart']]) {
      const { service, calls } = fakeService();
      const answer = await call({ service, method, path, headers: { origin: 'http://evil.test' } });
      assertFailure(answer, 403, 'cross-origin');
      assert.deepEqual(calls, [], `${method} ${path} must be fenced`);
    }
  });

  it('admits a same-origin mutation and an origin-less one', async () => {
    const { service } = fakeService();
    const sameOrigin = await call({
      service,
      method: 'POST',
      path: '/start',
      headers: { origin: `http://${HOST}` },
    });
    assert.equal(sameOrigin.status, 200);

    // curl and the Host itself send no Origin; the fence is a browser control.
    const noOrigin = await call({ service, method: 'POST', path: '/start' });
    assert.equal(noOrigin.status, 200);
  });

  it('never fences a read', async () => {
    const { service } = fakeService();
    const answer = await call({ service, path: '/state', headers: { origin: 'http://evil.test' } });
    assert.equal(answer.status, 200);
    assert.equal(answer.json.ok, true);
  });

  it('answers unknown routes and unknown methods with 404', async () => {
    const { service } = fakeService();
    assertFailure(await call({ service, path: '/nope' }), 404, 'unknown-route');
    // A known path with the wrong verb is not that route.
    assertFailure(await call({ service, path: '/start' }), 404, 'unknown-route');
    assertFailure(await call({ service, method: 'PUT', path: '/state', body: {} }), 404, 'unknown-route');
  });

  it('keeps the machine code and status of a refused operation', async () => {
    const failures = new Map([
      ['start', new SettingsError('exposed-without-key', 'binding 0.0.0.0 would offer remote control', { host: '0.0.0.0' })],
    ]);
    const exposed = fakeService(failures);
    const answer = await call({ service: exposed.service, method: 'POST', path: '/start' });
    assertFailure(answer, 400, 'exposed-without-key', ['params']);
    assert.deepEqual(answer.json.params, { host: '0.0.0.0' });

    const notRunning = fakeService(new Map([['stop', new SettingsError('not-running', 'the gateway is not running')]]));
    assertFailure(await call({ service: notRunning.service, method: 'POST', path: '/stop' }), 409, 'not-running');
  });

  it('reports an unexpected failure without leaking the response lifecycle', async () => {
    const boom = fakeService(new Map([['state', new Error('database on fire')]]));
    const logged = [];
    const api = createApi({ service: boom.service, logger: (level, message) => logged.push({ level, message }) });
    const res = makeRes();
    await api.handler(makeReq({ method: 'GET', url: `${API_PREFIX}/state` }), res);
    const json = JSON.parse(res.body);
    assert.equal(res.status, 500);
    assert.equal(json.ok, false);
    assert.equal(json.code, 'server-error');
    assert.match(json.error, /database on fire/u);
    // A 5xx is the Host's problem to diagnose, so it reaches the Host log.
    assert.equal(logged.length, 1);
    assert.equal(logged[0].level, 'error');
  });
});

describe('dsh-remote-cua remote_cua tool', () => {
  it('answers status with the bounded summary and no log ring', async () => {
    const { service } = fakeService();
    const tool = createRemoteCuaTool(service);
    assert.equal(tool.name, 'remote_cua');
    assert.deepEqual(tool.parameters.required, ['action']);
    assert.deepEqual(tool.parameters.properties.action.enum, ['status', 'start', 'stop', 'restart', 'probe', 'logs', 'configure']);

    const summary = await tool.execute({ action: 'status' });
    assert.equal(Object.hasOwn(summary, 'logs'), false, 'the ring belongs to the logs action only');
    assert.equal(summary.logLines, 1);
    assert.equal(summary.state, 'running');
    assert.equal(summary.url, 'http://127.0.0.1:8787/cua-mcp/mcp');
    assert.equal(summary.keyHint, '…f3a1');
    assert.equal(summary.settings.port, 8787);
    assert.deepEqual(summary.tools, ['cua_get_api_reference']);
    assert.equal(summary.startedAt, new Date(1_700_000_000_000).toISOString());
    // No action may hand the API key to the model.
    assert.equal(JSON.stringify(summary).includes('test-key-0123456789'), false);
  });

  it('projects the same envelope the route answers', async () => {
    const { service } = fakeService();
    const envelope = await service.state();
    const projected = summarize(envelope);
    assert.equal(projected.port, envelope.gateway.port);
    assert.equal(projected.restartRequired, false);
    assert.equal(projected.logLines, envelope.logs.length);
  });

  it('forwards configure to the one implementation', async () => {
    const { service, calls } = fakeService();
    const tool = createRemoteCuaTool(service);
    const answer = await tool.execute({ action: 'configure', settings: { port: 9000 } });
    assert.deepEqual(calls.find((entry) => entry.name === 'updateSettings').payload, { port: 9000 });
    assert.equal(answer.restartRequired, true);
    assert.equal(answer.settings.port, 9000);
    assert.equal(answer.state.state, 'running');
  });

  it('refuses an unknown action or an unknown settings field before doing any work', async () => {
    const { service, calls } = fakeService();
    const tool = createRemoteCuaTool(service);
    await assert.rejects(() => tool.execute({ action: 'nope' }), /action/u);
    await assert.rejects(() => tool.execute({ action: 'configure', settings: { bogus: 1 } }), /bogus/u);
    assert.deepEqual(calls, []);
  });

  it('refuses configure without a settings object', async () => {
    const { service } = fakeService();
    const tool = createRemoteCuaTool(service);
    await assert.rejects(() => tool.execute({ action: 'configure' }), /settings/u);
    await assert.rejects(() => tool.execute({}), /action/u);
    await assert.rejects(() => tool.execute(null), /action/u);
  });

  it('answers logs newest last and bounded by the caller', async () => {
    const { service } = fakeService();
    const tool = createRemoteCuaTool(service);
    const answer = await tool.execute({ action: 'logs', lines: 1 });
    assert.equal(answer.total, 1);
    assert.equal(answer.returned, 1);
    assert.equal(answer.lines.length, 1);
    assert.equal(answer.lines[0].level, 'info');
    assert.match(answer.lines[0].at, /^\d{4}-\d{2}-\d{2}T/u);
  });

  it('renders its canonical value as JSON text', async () => {
    const { service } = fakeService();
    const tool = createRemoteCuaTool(service);
    const value = await tool.execute({ action: 'status' });
    const rendered = tool.output.render({ action: 'status' }, value);
    assert.equal(rendered.length, 1);
    assert.equal(rendered[0].type, 'text');
    assert.deepEqual(JSON.parse(rendered[0].text), value);
  });
});

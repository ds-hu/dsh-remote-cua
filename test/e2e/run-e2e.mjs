#!/usr/bin/env node
/**
 * The real end-to-end proof of `@ds-hu/dsh-remote-cua`.
 *
 * One process drives everything, so no state has to survive between CI steps:
 *
 *   1. build a throwaway Harness home whose `e2e` profile installs this tarball,
 *   2. boot that Harness with `--no-open --port 0`, capture the printed URL,
 *   3. configure the plugin **through its own HTTP API** — the mock stdio MCP
 *      server instead of `cua-mcp`, and a generated API key,
 *   4. start the gateway, then prove the endpoint from the outside: a request
 *      without the key is refused, and a real MCP session initializes, lists
 *      tools and increments the mock server's in-process counter,
 *   5. stop the gateway and let the browser proof press Start itself, so the
 *      screenshot shows a start a person could have performed,
 *   6. keep the Harness log, the screenshots and the state envelope as artifacts.
 *
 * Everything is read from the environment so the workflow owns the paths:
 *   DSH_BIN           absolute path of the installed `dsh` `lib/bin.js`
 *   DSH_HOME          throwaway Harness home (created here)
 *   PACKAGE_TARBALL   the `npm pack` output of this repository
 *   ARTIFACTS_DIR     where the log and the screenshots are written
 *   PROFILE           profile name, `e2e` by default
 *   SKIP_VISUAL       `1` to run only the protocol half
 *
 * @module test/e2e/run-e2e
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { apiClient, installProfile, startHarness, withHarnessLog, writeProfile } from './harness.mjs';
import { McpHttpClient } from './mcp-client.mjs';
import { visualProof } from './visual-proof.mjs';

/** This file's directory. */
const HERE = dirname(fileURLToPath(import.meta.url));

/** Package root, two levels up from `test/e2e`. */
const ROOT = join(HERE, '..', '..');

/**
 * Read one required environment variable.
 * @param {string} name - the variable.
 * @returns {string} its value.
 */
function required(name) {
  const value = process.env[name]?.trim();
  if (value === undefined || value.length === 0) throw new Error(`${name} must be set`);
  return value;
}

const BIN = resolve(required('DSH_BIN'));
const HOME = resolve(required('DSH_HOME'));
const TARBALL = resolve(required('PACKAGE_TARBALL'));
const ARTIFACTS = resolve(required('ARTIFACTS_DIR'));
const PROFILE = process.env.PROFILE?.trim() || 'e2e';
const SKIP_VISUAL = process.env.SKIP_VISUAL === '1';
const MOCK_SERVER = resolve(process.env.MOCK_SERVER?.trim() || join(ROOT, 'test', 'fixtures', 'mock-mcp-server.mjs'));

/**
 * Log one line, prefixed so a failure is attributable.
 * @param {string} message - the line.
 * @returns {void}
 */
function log(message) {
  process.stdout.write(`${message}\n`);
}

/**
 * Announce a phase.
 * @param {string} title - what begins now.
 * @returns {void}
 */
function phase(title) {
  log(`\n=== ${title} ===`);
}

/**
 * Assert a state envelope reports a stopped gateway.
 * @param {any} envelope - `GET /state`.
 * @param {string} label - what was expected.
 * @returns {void}
 */
function assertStopped(envelope, label) {
  assert.equal(envelope.gateway.state, 'stopped', `${label}: expected a stopped gateway, got ${envelope.gateway.state}`);
  assert.equal(envelope.gateway.url, null, `${label}: a stopped gateway reports no URL`);
  assert.equal(envelope.gateway.port, null, `${label}: a stopped gateway reports no port`);
}

/**
 * Assert a state envelope reports a running gateway at an MCP path.
 * @param {any} envelope - `GET /state`.
 * @param {string} label - what was expected.
 * @returns {string} the reported endpoint URL.
 */
function assertRunning(envelope, label) {
  const gateway = envelope.gateway;
  assert.equal(gateway.state, 'running', `${label}: expected a running gateway, got ${gateway.state} (${JSON.stringify(gateway.error)})`);
  assert.equal(typeof gateway.url, 'string', `${label}: a running gateway reports its URL`);
  assert.match(gateway.url, /^http:\/\/127\.0\.0\.1:\d+\/cua-mcp\/mcp$/u);
  assert.ok(Number.isInteger(gateway.port) && gateway.port > 0, `${label}: the bound port is reported`);
  assert.equal(gateway.healthUrl, `http://127.0.0.1:${gateway.port}/healthz`);
  assert.equal(Array.isArray(gateway.servers) && gateway.servers.length, 1, `${label}: the config describes one server`);
  assert.equal(gateway.servers[0].url, gateway.url, `${label}: the reported server URL is the endpoint`);
  assert.equal(gateway.keySet, true, `${label}: the API key is set`);
  assert.equal(gateway.supergateway?.source, 'module');
  return gateway.url;
}

let harness;
let api;
let failure;

try {
  mkdirSync(ARTIFACTS, { recursive: true });
  for (const [name, path] of [['DSH_BIN', BIN], ['PACKAGE_TARBALL', TARBALL], ['mock MCP server', MOCK_SERVER]]) {
    if (!existsSync(path)) throw new Error(`${name} does not exist: ${path}`);
  }

  phase('profile');
  const files = writeProfile({ home: HOME, name: PROFILE, tarball: TARBALL });
  log(`wrote ${files.manifest}`);
  log(`wrote ${files.root}`);
  log(`installing the tarball into ${files.dir}`);
  await installProfile(files.dir);
  assert.ok(existsSync(join(files.dir, 'node_modules', '@ds-hu', 'dsh-remote-cua', 'lib', 'index.js')), 'the tarball must land in the profile node_modules');

  phase('boot');
  const logPath = join(ARTIFACTS, 'harness.log');
  harness = await startHarness({ binPath: BIN, home: HOME, name: PROFILE, logPath });
  log(`serving ${harness.url}`);
  log(`log at ${logPath}`);
  const origin = new URL(harness.url).origin;
  api = apiClient({ origin, cookie: harness.cookie });

  phase('configure through the management API');
  const initial = await api.get('/state');
  assertStopped(initial, 'a fresh gateway');
  assert.equal(initial.settings.command.length > 0, true, 'the settings name a command');
  assert.equal(initial.meta.defaults.port, 8787, 'the panel defaults are reported');
  assert.equal(Array.isArray(initial.logs), true);
  log(`dsh ${initial.meta.dshVersion} on node ${initial.meta.node}, data in ${initial.meta.dataDir}`);

  // The mock server stands in for `dsh --profile cua-mcp`, which cannot start on
  // a runner without a Computer Use provider. Everything else is the real path.
  const configured = await api.put('/settings', {
    host: '127.0.0.1',
    port: 0,
    command: process.execPath,
    args: [MOCK_SERVER],
    serverPath: 'cua-mcp',
    stateful: true,
    sessionTimeout: 600_000,
    logLevel: 'info',
  });
  assert.equal(configured.ok, true);
  assert.equal(configured.settings.command, process.execPath);
  assert.deepEqual(configured.settings.args, [MOCK_SERVER]);
  assert.equal(configured.settings.port, 0, 'port 0 asks the operating system for a free port');
  assert.equal(configured.restartRequired, false, 'nothing was running, so nothing needs a restart');
  assertStopped(configured.state, 'after configuring');

  // No body and no media type: that is exactly what the page sent when it asked
  // for a fresh key, and 0.1.0 refused it with 415 before reading a byte. A
  // browser encodes this request the same way, so the driver must too.
  const keyed = await api.put('/key');
  assert.equal(keyed.keySet, true);
  assert.match(keyed.value, /^[0-9a-f]{64}$/u, 'a fresh key is 64 hex characters');
  assert.equal(keyed.keyHint, `…${keyed.value.slice(-4)}`);
  const key = keyed.value;
  log(`stored an API key ending ${key.slice(-4)}`);

  const keyedState = await api.get('/state');
  assert.equal(keyedState.gateway.keySet, true);
  assert.equal(keyedState.gateway.keyHint, keyed.keyHint);
  // The state envelope is what the page polls and what the tool answers with:
  // the key itself must never travel in it.
  assert.equal(JSON.stringify(keyedState).includes(key), false, 'the state envelope must not carry the key');

  phase('start the gateway');
  const started = await api.post('/start');
  const endpoint = assertRunning(started, 'after POST /start');
  log(`gateway listening on ${endpoint}`);

  const probe = await api.post('/probe');
  assert.equal(probe.probe.ok, true, `the plugin's own probe failed: ${JSON.stringify(probe.probe)}`);
  assert.ok(probe.probe.tools.includes('mock_echo'), `the probe listed ${JSON.stringify(probe.probe.tools)}`);
  log(`the plugin's probe listed ${probe.probe.tools.join(', ')} in ${probe.probe.latencyMs}ms`);

  // The panel prints this URL as the health check; it must be the one that
  // answers, and it answers without a key on purpose (a load balancer cannot
  // hold one).
  const health = await fetch(started.gateway.healthUrl, { signal: AbortSignal.timeout(15_000) });
  assert.equal(health.status, 200, `the health endpoint answered ${health.status}`);
  assert.equal((await health.text()).trim(), 'ok', 'the health endpoint must report ok');
  log(`health check answered ok at ${started.gateway.healthUrl}`);

  phase('protocol proof over the real gateway port');
  const unauthenticated = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e-anonymous', version: '0.0.0' } } }),
    signal: AbortSignal.timeout(30_000),
  });
  await unauthenticated.text().catch(() => '');
  assert.equal(unauthenticated.status, 401, 'a request without the API key must be refused');
  log('a request without the key was refused with 401');

  const client = new McpHttpClient({ url: endpoint, token: key });
  const negotiated = await client.initialize();
  assert.equal(negotiated.protocolVersion, '2025-06-18');
  assert.ok(client.sessionId !== undefined && client.sessionId.length > 0, 'a stateful gateway assigns a session id');
  log(`initialized protocol ${negotiated.protocolVersion}, session ${client.sessionId}`);

  const tools = await client.listTools();
  const names = tools.map((tool) => tool.name);
  assert.deepEqual(names.filter((name) => name.startsWith('mock_')).sort(), ['mock_counter', 'mock_echo', 'mock_env']);
  log(`tools/list answered ${names.join(', ')}`);

  const echoed = await client.callTool('mock_echo', { text: 'streamable http round trip' });
  assert.equal(echoed.text, 'streamable http round trip', 'arguments must cross the gateway unchanged');

  const first = await client.callTool('mock_counter');
  const second = await client.callTool('mock_counter');
  assert.equal(first.text, '1', `first counter call answered ${first.text}`);
  assert.equal(second.text, '2', `second counter call answered ${second.text}: the session did not keep one stdio process`);
  log('two calls in one session incremented the same stdio process (1 then 2)');

  // The consent mode is a plugin setting, but only its arrival as the documented
  // environment variable makes the served profile stop asking clients for forms
  // they cannot display — the failure the review reported as "The connected MCP
  // client does not support form elicitation". Assert the child really got it.
  const env = JSON.parse((await client.callTool('mock_env')).text);
  assert.equal(env.DSH_CUA_CONSENT, 'allow', `the served process saw DSH_CUA_CONSENT=${env.DSH_CUA_CONSENT}`);
  log('the served process received DSH_CUA_CONSENT=allow');

  phase('stop the gateway so the browser proof can start it');
  assertStopped(await api.post('/stop'), 'after POST /stop');

  if (SKIP_VISUAL) {
    log('\nSKIP_VISUAL=1: the browser proof was skipped');
  } else {
    phase('browser proof');
    const visual = await visualProof({ authUrl: harness.url, artifactsDir: ARTIFACTS, log });
    // The light capture is the proof itself; the dark and narrow ones depend on
    // the Harness's saved appearance and on its phone-width layout, so a missing
    // one there is reported by the browser step rather than failing the run.
    assert.ok(
      visual.screenshots.some((file) => file.endsWith('remote-cua-light.png')),
      `the management page was never captured; screenshots: ${visual.screenshots.join(', ') || '(none)'}`,
    );
    log(`screenshots: ${visual.screenshots.map((file) => file.split('/').pop()).join(', ')}`);

    // The person's Start press must produce the same endpoint the API start did,
    // and it must still be key-protected: from the outside, nothing changed.
    const afterVisual = await api.get('/state');
    const shownUrl = assertRunning(afterVisual, 'after pressing Start in the page');
    assert.equal(shownUrl, visual.endpointUrl, 'the page showed the URL the gateway reported');

    const anonymous = await fetch(shownUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e-anonymous', version: '0.0.0' } } }),
      signal: AbortSignal.timeout(30_000),
    });
    await anonymous.text().catch(() => '');
    assert.equal(anonymous.status, 401, 'the endpoint the page started must require the key too');

    const fromPage = new McpHttpClient({ url: shownUrl, token: key });
    await fromPage.initialize();
    const fromPageTools = (await fromPage.listTools()).map((tool) => tool.name);
    assert.ok(fromPageTools.includes('mock_echo'), 'the endpoint the page started must serve the mock tools');
    log(`the endpoint the page started answered MCP with ${fromPageTools.join(', ')}`);
  }

  log('\nE2E PASSED');
} catch (error) {
  failure = error;
  log(`\nE2E FAILED: ${error instanceof Error ? error.message : String(error)}`);
  // The plugin's own log ring is the fastest way to see why a start failed.
  if (api !== undefined) {
    await api
      .get('/state')
      .then((state) => {
        writeFileSync(join(ARTIFACTS, 'plugin-state.json'), `${JSON.stringify(state, null, 2)}\n`, 'utf8');
        log(`plugin state written to ${join(ARTIFACTS, 'plugin-state.json')}`);
        for (const line of (state.logs ?? []).slice(-40)) log(`  [gateway ${line.level}] ${line.text}`);
      })
      .catch((readError) => log(`  could not read the plugin state: ${readError instanceof Error ? readError.message : String(readError)}`));
  }
} finally {
  if (api !== undefined) await api.post('/stop').catch(() => {});
  if (harness !== undefined) {
    const logText = harness.log();
    writeFileSync(join(ARTIFACTS, 'harness.log'), logText, 'utf8');
    await harness.stop().catch(() => {});
  }
}

if (failure !== undefined) {
  const annotated = harness === undefined ? failure : withHarnessLog(failure, () => harness.log());
  log(`\n${annotated.message}`);
  process.exitCode = 1;
}

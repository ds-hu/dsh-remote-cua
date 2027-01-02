/**
 * Gateway flags and the supervisor's idle snapshot.
 *
 * The flags object is the whole interface to `supergateway`: a field in the
 * wrong place is refused at start, which no unit test can otherwise see, so
 * every field the contract names is pinned here — including where it may NOT
 * appear. Nothing in this file starts a listener: starting one is the
 * end-to-end suite's job.
 *
 * Run: node --test test/gateway.test.mjs
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { createGateway, GatewayError, gatewayFlags } from '../lib/gateway.js';
import { defaultSettings, normalizeSettings } from '../lib/settings.js';

/** Defaults with detection pinned, so the asserted command describes the code, not the machine. */
const DEFAULTS = defaultSettings({ env: {}, argv: [], execPath: '/opt/node/bin/node' });

/**
 * Normalize a patch over the defaults.
 * @param {object} patch - the fields under test.
 * @returns {object} the normalized document.
 */
function settingsWith(patch) {
  return normalizeSettings(patch, { base: DEFAULTS });
}

/**
 * What one `mcpServers` entry resolves to, as supergateway reads it: an entry
 * value wins, otherwise the top-level value applies. Encoding the inheritance
 * here keeps the test honest about where a flag may live.
 * @param {object} flags - the object handed to `startSupergateway`.
 * @param {string} name - the server name.
 * @returns {Record<string, unknown>} the effective server settings.
 */
function resolvedServer(flags, name) {
  const { mcpServers, ...defaults } = flags.config;
  const entry = mcpServers?.[name];
  assert.ok(entry !== undefined, `the flags must describe a server named ${name}`);
  return { ...defaults, ...entry };
}

describe('dsh-remote-cua gateway flags', () => {
  it('describes one streamableHttp server for the stdio command', () => {
    const flags = gatewayFlags(DEFAULTS, undefined);
    const config = flags.config;

    assert.equal(config.port, 8787);
    assert.equal(config.host, '127.0.0.1');
    assert.equal(config.outputTransport, 'streamableHttp');
    assert.equal(config.stateful, true);
    assert.equal(config.sessionTimeout, 600_000);
    assert.equal(config.healthEndpoint, '/healthz');
    assert.deepEqual(Object.keys(config.mcpServers), ['cua-mcp']);

    const server = config.mcpServers['cua-mcp'];
    assert.equal(server.command, DEFAULTS.command);
    assert.deepEqual(server.args, DEFAULTS.args);
    assert.equal(server.stateful, true);
    assert.equal(server.sessionTimeout, 600_000);
    assert.equal(server.path, 'cua-mcp');
  });

  it('resolves to one server whose settings reach it from where they are set', () => {
    const flags = gatewayFlags(DEFAULTS, undefined);
    const resolved = resolvedServer(flags, 'cua-mcp');
    // `outputTransport`, `stateful`, `sessionTimeout` and `healthEndpoint` sit at
    // the top level and are inherited; a reader that only looks at the entry
    // would think nothing was configured.
    assert.equal(resolved.outputTransport, 'streamableHttp');
    assert.equal(resolved.stateful, true);
    assert.equal(resolved.sessionTimeout, 600_000);
    assert.equal(resolved.healthEndpoint, '/healthz');
    assert.equal(resolved.path, 'cua-mcp');
    assert.equal(resolved.command, DEFAULTS.command);
    assert.deepEqual(resolved.args, DEFAULTS.args);
  });

  it('describes the endpoint the contract documents', () => {
    // supergateway reports `${scheme}://${host}:${port}${path}/mcp` for a
    // streamableHttp server, so the pair (host, port, path) above is what makes
    // `http://127.0.0.1:8787/cua-mcp/mcp` reachable.
    const { config } = gatewayFlags(DEFAULTS, undefined);
    const path = config.mcpServers['cua-mcp'].path;
    assert.equal(`http://${config.host}:${config.port}/${path}/mcp`, 'http://127.0.0.1:8787/cua-mcp/mcp');
  });

  it('hands the consent mode to the served process as DSH_CUA_CONSENT', () => {
    // The default is `allow`: a client that cannot display an approval form —
    // DeepSeek Harness's own MCP client among them — is refused every
    // application and input request while the served profile asks for one.
    const byDefault = gatewayFlags(settingsWith({ env: {} }), undefined);
    assert.deepEqual(byDefault.config.mcpServers['cua-mcp'].env, { DSH_CUA_CONSENT: 'allow' });

    const asking = gatewayFlags(settingsWith({ env: {}, cuaConsent: 'elicit' }), undefined);
    assert.deepEqual(asking.config.mcpServers['cua-mcp'].env, { DSH_CUA_CONSENT: 'elicit' });

    // An explicit environment entry is the person's own word and wins; the
    // service warns about the disagreement rather than guessing.
    const explicit = gatewayFlags(settingsWith({ env: { DSH_CUA_CONSENT: 'elicit' }, cuaConsent: 'allow' }), undefined);
    assert.deepEqual(explicit.config.mcpServers['cua-mcp'].env, { DSH_CUA_CONSENT: 'elicit' });
  });

  it('omits an inherited working directory and drops empty env entries', () => {
    const { config } = gatewayFlags(settingsWith({ env: {}, cwd: '' }), undefined);
    const server = config.mcpServers['cua-mcp'];
    // An empty `cwd` would be passed to spawn as a directory that does not
    // exist, so it must be absent rather than empty.
    assert.equal(Object.hasOwn(server, 'cwd'), false);
    const withValues = gatewayFlags(settingsWith({ env: { CUA_DEBUG: '1', CLEARED: '' } }), undefined);
    assert.deepEqual(withValues.config.mcpServers['cua-mcp'].env, { CUA_DEBUG: '1', DSH_CUA_CONSENT: 'allow' });
  });

  it('carries an environment and a working directory when they are set', () => {
    const settings = settingsWith({ env: { CUA_DEBUG: '1', CLEARED: '' }, cwd: '/tmp/work' });
    const { config } = gatewayFlags(settings, undefined);
    const server = config.mcpServers['cua-mcp'];
    assert.equal(server.env.CUA_DEBUG, '1');
    assert.equal(server.cwd, '/tmp/work');
  });

  it('lets the library choose the path when serverPath is empty', () => {
    const { config } = gatewayFlags(settingsWith({ serverPath: '' }), undefined);
    assert.equal(Object.hasOwn(config.mcpServers['cua-mcp'], 'path'), false);
  });

  it('hands the API key over as a file path, never as a key', () => {
    const keyFile = '/home/me/.dsh/remote-cua/api-key.txt';
    const withKey = gatewayFlags(DEFAULTS, keyFile);
    assert.equal(withKey.config.apiKeyFile, keyFile);
    // The path is the only credential input: a key in the JSON would end up in
    // the panel, the tool output, and every log line that dumps the flags.
    assert.equal(JSON.stringify(withKey).includes('"apiKey"'), false);

    const withoutKey = gatewayFlags(DEFAULTS, undefined);
    assert.equal(Object.hasOwn(withoutKey.config, 'apiKeyFile'), false);
  });

  it('passes the log level through to the library', () => {
    assert.equal(gatewayFlags(DEFAULTS, undefined).logLevel, 'info');
    assert.equal(gatewayFlags(settingsWith({ logLevel: 'none' }), undefined).logLevel, 'none');
    assert.equal(gatewayFlags(settingsWith({ logLevel: 'debug' }), undefined).logLevel, 'debug');
  });

  it('leaves the settings it was given untouched', () => {
    const settings = settingsWith({ env: { CUA_DEBUG: '1' } });
    const snapshot = structuredClone(settings);
    const { config } = gatewayFlags(settings, undefined);
    assert.deepEqual(settings, snapshot);

    // The supervisor keeps a copy: a caller that edits the flags afterwards must
    // not change what the next start would run.
    config.mcpServers['cua-mcp'].args.push('--mutated');
    config.mcpServers['cua-mcp'].env.CUA_DEBUG = '0';
    assert.deepEqual(settings.args, snapshot.args);
    assert.deepEqual(settings.env, snapshot.env);
  });

  it('is refused by supergateway only for the settings it also refuses', async (t) => {
    const library = await import('supergateway').catch(() => undefined);
    if (library === undefined || typeof library.configOf !== 'function') {
      t.skip('supergateway is not installed here; run npm ci to cross-check the flags against the library');
      return;
    }
    // `configOf` resolves and validates a flags object exactly as a start would,
    // without listening: it is the only way to prove the shape is acceptable.
    //
    // `apiKeyFile` is read while resolving, not while serving, so the file has to
    // exist for the cross-check to reach the parts under test. That is also why
    // `lib/service.js` passes the path only when a key is actually stored.
    const keyDir = await mkdtemp(join(tmpdir(), 'remote-cua-flags-'));
    try {
      const apiKeyFile = join(keyDir, 'api-key.txt');
      await writeFile(apiKeyFile, 'cross-check-key\n', 'utf8');
      const flags = gatewayFlags(settingsWith({ env: { CUA_DEBUG: '1' } }), apiKeyFile);
      const config = await library.configOf(flags);
      assert.deepEqual(Object.keys(config.mcpServers), ['cua-mcp']);
      assert.equal(config.mcpServers['cua-mcp'].command, DEFAULTS.command);
      assert.deepEqual(config.mcpServers['cua-mcp'].args, [...DEFAULTS.args]);
      assert.equal(config.mcpServers['cua-mcp'].env.CUA_DEBUG, '1');
      assert.equal(config.port, 8787);
      assert.equal(config.host, '127.0.0.1');
      assert.equal(config.apiKeyFile, apiKeyFile);

      // A server named `cua-mcp` is served at the library's default `/cua-mcp`,
      // and a printed config leaves a default path out — which is how the endpoint
      // URL becomes `/cua-mcp/mcp` whether or not this plugin sets `path`.
      assert.equal(Object.hasOwn(config.mcpServers['cua-mcp'], 'path'), false);

      // A path that is NOT the default must survive to the library unchanged, or
      // the panel would show one URL and the gateway would serve another.
      const moved = await library.configOf(gatewayFlags(settingsWith({ serverPath: 'elsewhere' }), undefined));
      assert.equal(moved.mcpServers['cua-mcp'].path, '/elsewhere');
    } finally {
      await rm(keyDir, { recursive: true, force: true });
    }
  });
});

describe('dsh-remote-cua gateway snapshot', () => {
  it('reports an idle supervisor without touching the library or a port', () => {
    const gateway = createGateway();
    const snapshot = gateway.snapshot();
    assert.equal(snapshot.state, 'stopped');
    assert.equal(snapshot.url, null);
    assert.equal(snapshot.healthUrl, null);
    assert.equal(snapshot.port, null);
    assert.equal(snapshot.host, null);
    assert.equal(snapshot.serverPath, '');
    assert.equal(snapshot.startedAt, null);
    assert.equal(snapshot.uptimeMs, null);
    assert.equal(snapshot.error, null);
    assert.deepEqual(snapshot.warnings, []);
    assert.deepEqual(snapshot.servers, []);
    assert.equal(snapshot.supergateway, null, 'the library must not be resolved before a start');
    assert.deepEqual(gateway.logs(), []);
    assert.equal(gateway.appliedSettings(), null);
  });

  it('stops an idle supervisor without inventing a log line', async () => {
    const gateway = createGateway();
    const snapshot = await gateway.stop();
    assert.equal(snapshot.state, 'stopped');
    // `stop()` on a stopped gateway clears a previous error; it did not stop
    // anything, so it must not claim it did.
    assert.deepEqual(gateway.logs(), []);
  });

  it('exposes the error class the adapters translate', () => {
    const error = new GatewayError('already-running', 'the gateway is already running');
    assert.equal(error.name, 'GatewayError');
    assert.equal(error.code, 'already-running');
    assert.ok(error instanceof Error);
  });
});

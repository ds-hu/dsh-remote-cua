/**
 * The service: the layer that owns the exposure rule.
 *
 * Whether a reachable bind may be *served* depends on whether an API key is
 * stored, so it cannot be answered by the settings document alone. This suite
 * pins the rule where it can read the key — `lib/service.js` — because a host
 * regression once put it in `normalizeSettings`, and the panel then answered
 * `400 exposed-without-key` to the very save its own message told the person to
 * perform: set a key, then bind the address.
 *
 * Nothing here opens a port or spawns a process: the gateway is a double that
 * records what the service asks of it, and the data directory is a temporary one.
 *
 * The last two describes pin the other two things only this layer can answer:
 * the `port-reassigned` advisory (a busy port is a fact about the listener, not
 * about the document) and the probe's use of the stored key.
 *
 * Run: node --test test/service.test.mjs
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { createService } from '../lib/service.js';
import { apiKeyFilePath, defaultSettings, loadSettings } from '../lib/settings.js';

/** Settings with detection pinned, so the document describes the code, not the machine. */
const BASE = defaultSettings({ env: {}, argv: [], execPath: '/opt/node/bin/node' });

/** A dialable host for a URL, mirroring what the real supervisor reports. */
function dialHost(host) {
  if (host === '0.0.0.0' || host === '::') return '127.0.0.1';
  return host;
}

/** A stopped supervisor's snapshot, as the real one reports it. */
const STOPPED_SNAPSHOT = Object.freeze({
  state: 'stopped',
  host: null,
  port: null,
  url: null,
  healthUrl: null,
  serverPath: '',
  startedAt: null,
  uptimeMs: null,
  error: null,
  warnings: [],
  servers: [],
  supergateway: null,
});

/**
 * A running supervisor's snapshot: asked for `asked`, listening on `bound`.
 *
 * The two ports are separate arguments because the library may bind another one
 * when the asked-for port is busy — the situation the service's `port-reassigned`
 * advisory exists for.
 * @param {object} asked - the settings the listener was started with.
 * @param {number} [bound] - the port it bound; the asked-for one by default.
 * @returns {object} the snapshot.
 */
function runningSnapshot(asked, bound = asked.port) {
  const origin = `http://${dialHost(asked.host)}:${bound}`;
  const url = `${origin}/${asked.serverPath}/mcp`;
  return {
    state: 'running',
    host: asked.host,
    port: bound,
    url,
    healthUrl: `${origin}${asked.healthEndpoint}`,
    serverPath: asked.serverPath,
    startedAt: 1_700_000_000_000,
    uptimeMs: 12_345,
    error: null,
    warnings: [],
    servers: [{ name: asked.serverName, url }],
    supergateway: { version: '4.5.0', source: 'module' },
  };
}

/**
 * A recording stand-in for `lib/gateway.js`'s supervisor.
 *
 * `snapshot()` mirrors the real one field for field, because `service.state()`
 * folds it into the panel's envelope and a missing field would be reported as a
 * service bug rather than as a double's shortcoming.
 * @returns {object} the double, with its `calls` log and a `script()` hook.
 */
function fakeGateway() {
  /** Every operation the service asked for, oldest first. */
  const calls = [];
  /** The settings of the current run, or null when stopped. */
  let running = null;
  /** A reported pair no start produced: a busy port, or a run already stopped. */
  let scripted = null;

  /**
   * The gateway's part of the state envelope, as the supervisor answers it.
   * @returns {object} the snapshot.
   */
  const snapshot = () => {
    if (scripted !== null) return { ...scripted.snapshot };
    return running === null ? { ...STOPPED_SNAPSHOT } : runningSnapshot(running);
  };

  return {
    calls,
    snapshot,
    /**
     * Report a supervisor state that no start produced, so a comparison the
     * service makes can be exercised without contriving a listener.
     * @param {{ snapshot: object, applied: object|null }} pair - what `snapshot()` and `appliedSettings()` answer.
     * @returns {void}
     */
    script: ({ snapshot: reported, applied }) => {
      scripted = { snapshot: reported, applied };
    },
    start: async (settings, options) => {
      calls.push({ name: 'start', settings, options });
      running = { ...settings };
      return snapshot();
    },
    stop: async (options) => {
      calls.push({ name: 'stop', options });
      running = null;
      return snapshot();
    },
    restart: async (settings, options) => {
      calls.push({ name: 'restart', settings, options });
      running = { ...settings };
      return snapshot();
    },
    probe: async ({ apiKey } = {}) => {
      calls.push({ name: 'probe', apiKey });
      return { ok: true, latencyMs: 3, tools: ['cua_run_code'], protocolVersion: '2025-06-18' };
    },
    setLogLimit: (limit) => {
      calls.push({ name: 'setLogLimit', limit });
    },
    clearLogs: () => {
      calls.push({ name: 'clearLogs' });
    },
    logs: () => [],
    appliedSettings: () => {
      if (scripted !== null) return scripted.applied === null ? null : { ...scripted.applied };
      return running === null ? null : { ...running };
    },
    dispose: async () => {
      calls.push({ name: 'dispose' });
      running = null;
      scripted = null;
    },
  };
}

/**
 * One service over a fresh temporary data directory and a fresh double.
 * @returns {{ service: object, gateway: object, dir: string, close: () => Promise<void> }} the fixture.
 */
async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'remote-cua-service-'));
  const gateway = fakeGateway();
  const service = createService({ settings: { ...BASE }, gateway, dir, env: {} });
  return {
    service,
    gateway,
    dir,
    close: async () => {
      await gateway.dispose();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('dsh-remote-cua service: saving settings', () => {
  it('refuses a reachable bind with no key and leaves the stored document alone', async () => {
    const { service, dir, close } = await fixture();
    try {
      // A document is already on disk, so a refused save cannot be mistaken for
      // an empty one: the port survives and the host does not move.
      const seeded = await service.updateSettings({ port: 9333 });
      assert.equal(seeded.settings.port, 9333);

      await assert.rejects(() => service.updateSettings({ host: '0.0.0.0' }), {
        code: 'exposed-without-key',
      });
      assert.equal(service.settings().host, '127.0.0.1', 'a refused save must not move the in-memory document');
      assert.equal(service.settings().port, 9333);

      const { settings: stored } = await loadSettings(dir, { defaults: BASE });
      assert.equal(stored.host, '127.0.0.1', 'the refused bind must not reach the disk');
      assert.equal(stored.port, 9333, 'the refusal must not discard the rest of the document');
    } finally {
      await close();
    }
  });

  it('accepts the same bind once a key is stored, and the endpoint then starts', async () => {
    const { service, gateway, dir, close } = await fixture();
    try {
      // The person's only path to a remote client: store the key, then bind.
      await assert.rejects(() => service.updateSettings({ host: '0.0.0.0' }), {
        code: 'exposed-without-key',
      });

      const key = await service.key.set();
      assert.equal(key.keySet, true);
      assert.match(key.value, /^[0-9a-f]{64}$/u, 'a generated key is 64 hex characters');

      const saved = await service.updateSettings({ host: '0.0.0.0' });
      assert.equal(saved.settings.host, '0.0.0.0');
      assert.equal(saved.restartRequired, false, 'nothing was running, so nothing needs a restart');
      assert.equal(saved.state.gateway.keySet, true, 'the panel must see that the endpoint will demand a key');
      assert.equal(saved.state.gateway.keyHint, key.keyHint);

      const { settings: stored, warnings } = await loadSettings(dir, { defaults: BASE });
      assert.equal(stored.host, '0.0.0.0', 'the document the panel shows must be the one on disk');
      // It must also survive a reload: healing a reachable bind back to the
      // defaults would silently undo the choice the key was stored to allow.
      assert.deepEqual(warnings, [], `the stored document must validate as written, got ${warnings.join('; ')}`);

      const started = await service.start();
      assert.equal(started.gateway.state, 'running');
      const call = gateway.calls.find((entry) => entry.name === 'start');
      assert.ok(call !== undefined, 'start must reach the supervisor');
      assert.equal(call.settings.host, '0.0.0.0');
      // The key is handed over as a file, so it never travels in an argument list.
      assert.equal(call.options.apiKeyFile, apiKeyFilePath(dir));
    } finally {
      await close();
    }
  });

  it('refuses to start a reachable bind whose key was deleted afterwards', async () => {
    const { service, gateway, close } = await fixture();
    try {
      await service.key.set();
      await service.updateSettings({ host: '0.0.0.0' });
      await service.key.clear();

      await assert.rejects(() => service.start(), { code: 'exposed-without-key' });
      assert.deepEqual(
        gateway.calls.filter((entry) => entry.name === 'start'),
        [],
        'no listener may be attempted for a bind that would be open',
      );
      // The document itself is untouched: the refusal is about serving it, not
      // about rewriting a saved choice behind the person's back.
      assert.equal(service.settings().host, '0.0.0.0');
      const state = await service.state();
      assert.equal(state.gateway.state, 'stopped');
      assert.equal(state.gateway.keySet, false);
    } finally {
      await close();
    }
  });

  it('accepts a reachable bind when insecure remote access is deliberate', async () => {
    const { service, dir, close } = await fixture();
    try {
      const saved = await service.updateSettings({ host: '0.0.0.0', allowInsecureRemote: true });
      assert.equal(saved.settings.host, '0.0.0.0');
      assert.equal(saved.settings.allowInsecureRemote, true);

      // Turning the hatch off afterwards is refused just like binding without a
      // key would be: the same rule, checked on the document about to be served.
      await assert.rejects(() => service.updateSettings({ allowInsecureRemote: false }), {
        code: 'exposed-without-key',
      });
      const { settings: stored } = await loadSettings(dir, { defaults: BASE });
      assert.equal(stored.allowInsecureRemote, true, 'the refused patch must not be half-applied');
      assert.equal(stored.host, '0.0.0.0');
    } finally {
      await close();
    }
  });

  it('saves and starts a loopback bind with no key at all', async () => {
    const { service, gateway, close } = await fixture();
    try {
      const saved = await service.updateSettings({ port: 9333 });
      assert.equal(saved.settings.host, '127.0.0.1');
      assert.equal(saved.settings.port, 9333);
      // The ring size belongs to the supervisor, so a save has to reach it.
      assert.deepEqual(
        gateway.calls.filter((entry) => entry.name === 'setLogLimit').map((entry) => entry.limit),
        [saved.settings.logLimit],
      );

      const started = await service.start();
      assert.equal(started.gateway.state, 'running');
      assert.equal(started.gateway.port, 9333, 'the supervisor bound the port the document names');
      const call = gateway.calls.find((entry) => entry.name === 'start');
      assert.equal(call.settings.port, 9333);
      assert.equal(call.options.apiKeyFile, undefined, 'a keyless endpoint is given no key file');
      assert.equal(call.options.logLimit, saved.settings.logLimit);
    } finally {
      await close();
    }
  });

  it('leaves a running gateway serving the old document after a save', async () => {
    const { service, close } = await fixture();
    try {
      await service.start();
      const saved = await service.updateSettings({ port: 9444 });
      // A save never interrupts a remote client: the person restarts when it suits.
      assert.equal(saved.state.gateway.state, 'running');
      assert.equal(saved.state.gateway.port, 8787, 'the live listener still serves the old port');
      assert.equal(saved.settings.port, 9444);
      assert.equal(saved.restartRequired, true, 'the panel must say the listener is behind the settings');
      // A port edit is not a busy port: the advisory compares the bound port with
      // the port the listener was *asked* for, so nothing was reassigned here and
      // `restartRequired` is the whole story the panel needs.
      assert.deepEqual(
        saved.state.gateway.warnings.filter((warning) => warning.code === 'port-reassigned'),
        [],
        'a save that is merely waiting for a restart must not claim the port was busy',
      );
    } finally {
      await close();
    }
  });
});

describe('dsh-remote-cua service: the port advisory', () => {
  it('names the port the listener was asked for when it bound another', async () => {
    const { service, gateway, close } = await fixture();
    try {
      // No start is contrived: what the service compares is the pair the
      // supervisor reports, so the double reports exactly that pair.
      // The document asks for 8787 and the listener was started with it, so
      // `restartRequired` stays false; only the bound port differs.
      const asked = BASE;
      gateway.script({ snapshot: runningSnapshot(asked, 41_234), applied: asked });

      const state = await service.state();
      const advisories = state.gateway.warnings.filter((warning) => warning.code === 'port-reassigned');
      assert.equal(advisories.length, 1, `expected one port advisory, got ${JSON.stringify(state.gateway.warnings)}`);
      assert.match(advisories[0].message, /\b8787\b/u, 'the message must name the port that was asked for');
      assert.match(advisories[0].message, /\b41234\b/u, 'the message must name the port that was bound');
      assert.equal(state.gateway.port, 41_234, 'the envelope reports the bound port, not the asked one');
      assert.equal(state.restartRequired, false, 'the listener serves exactly what the document asks for');
    } finally {
      await close();
    }
  });

  it('stays silent when the document asked for any free port', async () => {
    const { service, gateway, close } = await fixture();
    try {
      // `port: 0` asks the operating system to choose, so binding another number
      // is the request being honoured — there is no busy port to report.
      const asked = { ...BASE, port: 0 };
      gateway.script({ snapshot: runningSnapshot(asked, 41_234), applied: asked });
      await service.updateSettings({ port: 0 });

      const state = await service.state();
      assert.deepEqual(state.gateway.warnings, []);
      assert.equal(state.restartRequired, false, 'the listener was asked for the port it bound');
    } finally {
      await close();
    }
  });

  it('stays silent when the gateway is stopped', async () => {
    const { service, gateway, close } = await fixture();
    try {
      // The port stays non-null on purpose: the guard being proved is the state
      // check, and a null port would silence the advisory by itself.
      gateway.script({
        snapshot: { ...STOPPED_SNAPSHOT, port: 41_234 },
        applied: { ...BASE, port: 8787 },
      });

      const state = await service.state();
      assert.deepEqual(state.gateway.warnings, []);
      assert.equal(state.restartRequired, false, 'a stopped gateway has nothing to restart');
    } finally {
      await close();
    }
  });
});

describe('dsh-remote-cua service: probing', () => {
  it('probes through the supervisor with the stored key and keeps what it listed', async () => {
    const { service, gateway, close } = await fixture();
    try {
      const key = await service.key.set();
      const answer = await service.probe();

      const call = gateway.calls.find((entry) => entry.name === 'probe');
      assert.ok(call !== undefined, 'the probe must reach the supervisor');
      // The key is the panel's own secret: the probe presents it, the envelope never does.
      assert.equal(call.apiKey, key.value);
      assert.equal(answer.probe.ok, true);
      assert.equal(typeof answer.probe.checkedAt, 'number');
      assert.deepEqual(answer.state.meta.tools, ['cua_run_code'], 'the panel shows what the last probe listed');
      assert.equal(JSON.stringify(answer).includes(key.value), false, 'a probe answer must not carry the key');
    } finally {
      await close();
    }
  });
});

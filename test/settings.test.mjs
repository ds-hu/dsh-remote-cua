/**
 * Settings: detection, the accept/reject matrix, the API-key rules, and the
 * on-disk document.
 *
 * These tests encode `docs/CONTRACT.md` § "Settings document". The document is
 * validated here as a *shape*; the "exposed-without-key" rule depends on whether
 * a key is stored, so it belongs to `lib/service.js` and is proved in
 * `test/service.test.mjs`. This file keeps the predicate itself (`assertBindable`,
 * which is given `keySet`) and the shape checks that surround it.
 *
 * It touches only `lib/settings.js` and temporary directories: no network, no
 * Host, no gateway.
 *
 * Run: node --test test/settings.test.mjs
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, describe, it } from 'node:test';

import {
  API_KEY_FILE,
  MAX_LOG_LIMIT,
  SETTINGS_FILE,
  SETTINGS_VERSION,
  apiKeyFilePath,
  assertBindable,
  clearApiKey,
  defaultSettings,
  detectDshCommand,
  detectDshInstall,
  generateApiKey,
  isLoopbackHost,
  keyHint,
  loadSettings,
  normalizeSettings,
  readApiKey,
  resolveDataDir,
  saveSettings,
  warningsFor,
  writeApiKey,
} from '../lib/settings.js';

/** POSIX file modes are meaningless on Windows, where the check is skipped. */
const POSIX = process.platform !== 'win32';

/** Temporary directories, removed once the file's tests end. */
const created = [];

/**
 * A fresh temporary directory.
 * @returns {string} the absolute path.
 */
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'remote-cua-settings-'));
  created.push(dir);
  return dir;
}

/**
 * Defaults with every detection source pinned.
 *
 * Left alone, detection reads this machine: `process.argv[1]` may sit inside a
 * real dsh installation, so the asserted command would describe the runner
 * instead of the code. Both `env` and `argv` are therefore always explicit.
 * @param {object} [overrides] - detection sources to override.
 * @returns {object} a complete settings document.
 */
function defaults(overrides = {}) {
  return defaultSettings({ env: {}, argv: [], execPath: '/opt/node/bin/node', ...overrides });
}

after(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

/**
 * Run a settings call expected to be refused.
 * @param {() => unknown} operation - the call.
 * @param {string} code - the machine code the refusal must carry.
 * @param {string} label - what was attempted, for the failure message.
 * @returns {Error} the thrown error.
 */
function rejection(operation, code, label) {
  try {
    operation();
  } catch (error) {
    assert.equal(error.code, code, `${label}: expected code ${code}, got ${String(error.code)} (${error.message})`);
    assert.equal(typeof error.message, 'string', `${label}: a refusal must carry a message`);
    assert.ok(error.message.length > 0, `${label}: the message must not be empty`);
    return error;
  }
  assert.fail(`${label}: expected the value to be refused with ${code}`);
}

/**
 * Normalize one partial document over the defaults, to keep each case short.
 * @param {object} patch - the fields under test.
 * @returns {object} the normalized document.
 */
function normalized(patch) {
  return normalizeSettings(patch, { base: defaults() });
}

/**
 * Assert one partial document is refused as an invalid field.
 * @param {object} patch - the fields under test.
 * @param {string} label - the failing case.
 * @returns {Error} the refusal.
 */
function refused(patch, label) {
  return rejection(() => normalized(patch), 'invalid-field', label);
}

describe('dsh-remote-cua settings: defaults', () => {
  it('defaults to the cua-mcp stdio profile on loopback port 8787', () => {
    const settings = defaults();
    // The document shape is the contract's: a field nobody reads is how this
    // file drifts, so the exact key set is pinned.
    assert.deepEqual(Object.keys(settings).sort(), [
      'allowInsecureRemote',
      'args',
      'autostart',
      'command',
      'cuaConsent',
      'cwd',
      'env',
      'healthEndpoint',
      'host',
      'logLevel',
      'logLimit',
      'port',
      'serverName',
      'serverPath',
      'sessionTimeout',
      'stateful',
      'version',
    ]);
    assert.equal(settings.version, SETTINGS_VERSION);
    assert.equal(settings.version, 1);
    assert.equal(settings.serverName, 'cua-mcp');
    assert.equal(settings.serverPath, 'cua-mcp');
    // With no installation to point at, the only command that can be named is
    // the `dsh` on PATH; the install-directory case is below.
    assert.equal(settings.command, 'dsh');
    assert.deepEqual(settings.args, ['--profile', 'cua-mcp']);
    assert.equal(settings.cwd, '');
    assert.deepEqual(settings.env, {});
    assert.equal(settings.host, '127.0.0.1');
    assert.equal(settings.port, 8787);
    assert.equal(settings.stateful, true);
    assert.equal(settings.sessionTimeout, 600_000);
    assert.equal(settings.healthEndpoint, '/healthz');
    assert.equal(settings.logLevel, 'info');
    assert.equal(settings.logLimit, 200);
    // Allow, because the clients this gateway exists for cannot display the
    // approval form that `elicit` would ask them for.
    assert.equal(settings.cuaConsent, 'allow');
    assert.equal(settings.autostart, false);
    assert.equal(settings.allowInsecureRemote, false);
    assert.equal(isLoopbackHost(settings.host), true);
  });

  it('produces a document its own validator accepts unchanged', () => {
    const settings = defaults();
    assert.deepEqual(normalizeSettings(settings, { base: settings }), settings);
  });
});

describe('dsh-remote-cua settings: Harness detection', () => {
  it('trusts a launcher-provided install directory', () => {
    const install = detectDshInstall({ env: { DSH_INSTALL_DIR: '/opt/dsh' }, argv: [] });
    assert.equal(install.source, 'env');
    assert.equal(install.installDir, '/opt/dsh');
    assert.equal(install.binPath, join('/opt/dsh', 'lib', 'bin.js'));
    // No manifest there, so the version is unknown rather than invented.
    assert.equal(install.version, null);
  });

  it('recognizes the launcher it is running under from argv', () => {
    // A fake installation keeps this assertion independent of the machine: the
    // discovery rule is "argv[1] sits in a package named @deepseek-ai/dsh".
    const root = join(tempDir(), 'fake-dsh');
    mkdirSync(join(root, 'lib'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.4.0-rc.1' }), 'utf8');
    const entry = join(root, 'lib', 'bin.js');
    writeFileSync(entry, '', 'utf8');

    const install = detectDshInstall({ env: {}, argv: ['node', entry] });
    assert.equal(install.source, 'argv');
    assert.equal(install.installDir, root);
    assert.equal(install.binPath, entry);
    assert.equal(install.version, '0.4.0-rc.1');
  });

  it('detects nothing rather than guessing', () => {
    assert.deepEqual(detectDshInstall({ env: {}, argv: [] }), {
      installDir: null,
      binPath: null,
      version: null,
      source: null,
    });
    // argv[1] that sits in a package that is not dsh is not an installation.
    const root = join(tempDir(), 'some-other-tool');
    mkdirSync(join(root, 'lib'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'some-other-tool', version: '1.0.0' }), 'utf8');
    const entry = join(root, 'lib', 'bin.js');
    writeFileSync(entry, '', 'utf8');
    assert.equal(detectDshInstall({ env: {}, argv: ['node', entry] }).source, null);
  });

  it('runs the same Node as the Host when an installation is known', () => {
    const command = detectDshCommand({
      env: { DSH_INSTALL_DIR: '/opt/dsh' },
      argv: [],
      execPath: '/opt/node/bin/node',
    });
    assert.deepEqual(command, { command: '/opt/node/bin/node', args: [join('/opt/dsh', 'lib', 'bin.js'), '--profile', 'cua-mcp'] });
    assert.deepEqual(detectDshCommand({ env: {}, argv: [], execPath: '/opt/node/bin/node' }), {
      command: 'dsh',
      args: ['--profile', 'cua-mcp'],
    });
    // `defaultSettings` must carry the same answer, or the panel's reset button
    // and the boot defaults would disagree.
    assert.equal(defaults({ env: { DSH_INSTALL_DIR: '/opt/dsh' } }).command, '/opt/node/bin/node');
  });
});

describe('dsh-remote-cua settings: the data directory', () => {
  it('lives under the configured Harness home', () => {
    assert.equal(resolveDataDir({ env: { DSH_HOME: '/home/me/.dsh' } }), join('/home/me/.dsh', 'remote-cua'));
  });

  it('infers the home from where the bundle is installed', () => {
    const moduleUrl = pathToFileURL(
      '/home/me/.dsh/profiles/e2e/node_modules/@ds-hu/dsh-remote-cua/lib/settings.js',
    ).href;
    assert.equal(resolveDataDir({ env: {}, moduleUrl }), join('/home/me/.dsh', 'remote-cua'));
  });

  it('falls back to ~/.dsh when nothing names the home', () => {
    assert.equal(resolveDataDir({ env: {}, moduleUrl: import.meta.url }), join(homedir(), '.dsh', 'remote-cua'));
    assert.equal(apiKeyFilePath('/data'), join('/data', API_KEY_FILE));
    assert.equal(API_KEY_FILE, 'api-key.txt');
    assert.equal(SETTINGS_FILE, 'settings.json');
  });
});

describe('dsh-remote-cua settings: the accept/reject matrix', () => {
  it('accepts every integer port in 0..65535 and refuses the rest', () => {
    for (const port of [0, 1, 8080, 65535]) {
      assert.equal(normalized({ port }).port, port, `port ${port} must be accepted`);
    }
    for (const port of [65_536, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 'eight', true, {}, []]) {
      refused({ port }, `port ${JSON.stringify(port)}`);
    }
  });

  it('keeps the session timeout at one second or more, in whole milliseconds', () => {
    // supergateway validates its own `sessionTimeout` as an integer >= 1ms, so a
    // stored 0 would be refused at start rather than at save time.
    for (const sessionTimeout of [1_000, 60_000, 600_000, 86_400_000]) {
      assert.equal(normalized({ sessionTimeout }).sessionTimeout, sessionTimeout);
    }
    for (const sessionTimeout of [0, 999, -1, 1.5, 'soon', Number.NaN, true]) {
      refused({ sessionTimeout }, `sessionTimeout ${JSON.stringify(sessionTimeout)}`);
    }
  });

  it('keeps the log ring between 1 and 2000 lines', () => {
    for (const logLimit of [1, MAX_LOG_LIMIT]) {
      assert.equal(normalized({ logLimit }).logLimit, logLimit);
    }
    for (const logLimit of [0, MAX_LOG_LIMIT + 1, 2.5, 'many']) {
      refused({ logLimit }, `logLimit ${JSON.stringify(logLimit)}`);
    }
  });

  it('accepts only the three log levels', () => {
    for (const logLevel of ['debug', 'info', 'none']) {
      assert.equal(normalized({ logLevel }).logLevel, logLevel);
    }
    for (const logLevel of ['verbose', '', 'INFO', 1, null]) {
      refused({ logLevel }, `logLevel ${JSON.stringify(logLevel)}`);
    }
  });

  it('accepts only the two consent modes', () => {
    for (const cuaConsent of ['allow', 'elicit']) {
      assert.equal(normalized({ cuaConsent }).cuaConsent, cuaConsent);
    }
    for (const cuaConsent of ['approve', '', 'ALLOW', true, null]) {
      refused({ cuaConsent }, `cuaConsent ${JSON.stringify(cuaConsent)}`);
    }
  });

  it('refuses values that are not booleans where a flag is expected', () => {
    assert.equal(normalized({ stateful: false }).stateful, false);
    assert.equal(normalized({ autostart: true }).autostart, true);
    assert.equal(normalized({ allowInsecureRemote: true }).allowInsecureRemote, true);
    for (const patch of [{ stateful: 'true' }, { autostart: 0 }, { allowInsecureRemote: 'yes' }]) {
      refused(patch, `${Object.keys(patch)[0]} = ${JSON.stringify(Object.values(patch)[0])}`);
    }
  });

  it('requires the stdio arguments to be an array of strings without NUL', () => {
    assert.deepEqual(normalized({ args: [] }).args, []);
    assert.deepEqual(normalized({ args: ['--profile', 'cua-mcp'] }).args, ['--profile', 'cua-mcp']);
    for (const args of ['--profile cua-mcp', [1], ['a\0b'], null]) {
      refused({ args }, `args ${JSON.stringify(args)}`);
    }
  });

  it('validates environment names and values and drops cleared ones', () => {
    assert.deepEqual(normalized({ env: { CUA_DEBUG: '1' } }).env, { CUA_DEBUG: '1' });
    // An empty value is how the panel clears a field: it means "unset", so the
    // name must not reach the child's environment at all.
    assert.deepEqual(normalized({ env: { CUA_DEBUG: '', KEEP: 'yes' } }).env, { KEEP: 'yes' });
    refused({ env: { 'a=b': '1' } }, 'env name containing "="');
    refused({ env: { 'a\0b': '1' } }, 'env name containing NUL');
    refused({ env: { CUA_DEBUG: 'a\0b' } }, 'env value containing NUL');
    refused({ env: { CUA_DEBUG: 1 } }, 'non-string env value');
    refused({ env: ['CUA_DEBUG=1'] }, 'env as an array');
  });

  it('accepts loopback and remote literals as a host, refusing only unusable values', () => {
    for (const host of ['127.0.0.1', '::1', 'localhost', '[::1]']) {
      assert.equal(normalized({ host }).host, host);
    }
    for (const host of ['', '   ', 'has space', 8080]) {
      refused({ host }, `host ${JSON.stringify(host)}`);
    }
  });

  it('keeps cwd either empty or absolute', () => {
    assert.equal(normalized({ cwd: '' }).cwd, '');
    assert.equal(normalized({ cwd: '/tmp/work' }).cwd, '/tmp/work');
    refused({ cwd: 'relative/dir' }, 'relative cwd');
  });

  it('strips slashes off the server path and lets an empty one mean "let the library choose"', () => {
    assert.equal(normalized({ serverPath: 'cua-mcp' }).serverPath, 'cua-mcp');
    assert.equal(normalized({ serverPath: '/cua-mcp/' }).serverPath, 'cua-mcp');
    assert.equal(normalized({ serverPath: '' }).serverPath, '');
    refused({ serverPath: 'a b' }, 'serverPath with a space');
  });

  it('always stores the health endpoint as an absolute path', () => {
    assert.equal(normalized({ healthEndpoint: 'healthz' }).healthEndpoint, '/healthz');
    assert.equal(normalized({ healthEndpoint: '/-/healthy' }).healthEndpoint, '/-/healthy');
    assert.equal(normalized({ healthEndpoint: '' }).healthEndpoint, '/healthz');
    refused({ healthEndpoint: 'has space' }, 'healthEndpoint with a space');
  });

  it('refuses an empty command or server name', () => {
    refused({ command: '' }, 'empty command');
    refused({ command: '   ' }, 'blank command');
    refused({ serverName: 'has space' }, 'serverName with a space');
    refused({ serverName: '' }, 'empty serverName');
  });

  it('drops unknown keys and forces the schema version', () => {
    const settings = normalized({ serverName: 'remote', rogue: 1, version: 9, apiKey: 'leak' });
    assert.equal(settings.serverName, 'remote');
    assert.equal(settings.version, 1);
    for (const key of ['rogue', 'apiKey']) {
      assert.equal(Object.hasOwn(settings, key), false, `${key} must not be stored`);
    }
  });

  it('returns the document itself, not a wrapper', () => {
    const settings = normalized({ logLimit: 50 });
    // The panel and the service both treat the result as the document; a nested
    // `{ settings }` shape would silently store nothing.
    assert.equal(typeof settings.version, 'number');
    assert.equal(Object.hasOwn(settings, 'settings'), false);
    assert.equal(settings.logLimit, 50);
  });

  it('applies a patch over the current document rather than over the defaults', () => {
    const base = normalized({ port: 9000, logLimit: 99 });
    const patched = normalizeSettings({ logLimit: 5 }, { base });
    assert.equal(patched.port, 9000);
    assert.equal(patched.logLimit, 5);
  });

  it('refuses a document that is not an object', () => {
    for (const input of [[], 'settings', 42]) {
      rejection(() => normalizeSettings(input, { base: defaults() }), 'invalid-settings', `settings as ${JSON.stringify(input)}`);
    }
  });
});

describe('dsh-remote-cua settings: the exposed-without-key policy', () => {
  it('checks the shape of a reachable bind without judging whether it may be served', () => {
    // The exposure rule turns on whether a key is stored — a fact about the data
    // directory, not about this document — so `normalizeSettings` answers only
    // "is this document well formed". The fence lives in `lib/service.js`, which
    // can read the key; `test/service.test.mjs` proves it explains the rule
    // there. Pinning the refusal here is what made the panel unable to save a
    // reachable bind beside a stored key.
    for (const allowInsecureRemote of [false, true]) {
      const settings = normalizeSettings({ host: '0.0.0.0', allowInsecureRemote }, { base: defaults() });
      assert.equal(settings.host, '0.0.0.0');
      assert.equal(settings.allowInsecureRemote, allowInsecureRemote);
    }
    for (const host of ['0.0.0.0', '::', '192.168.1.10', 'example.test']) {
      assert.equal(normalized({ host }).host, host, `${host} is a well-formed host`);
    }
  });

  it('refuses a reachable address with no key, naming both escapes', () => {
    const error = rejection(
      () => assertBindable(normalized({ host: '0.0.0.0' }), { keySet: false }),
      'exposed-without-key',
      '0.0.0.0 with no key',
    );
    assert.match(error.message, /API key/u, 'the message must name the API key escape');
    assert.match(error.message, /allowInsecureRemote/u, 'the message must name the escape hatch');
    // The panel interpolates the address it refused into its own sentence.
    assert.deepEqual(error.params, { host: '0.0.0.0' });
    for (const host of ['192.168.1.10', 'example.test', '::']) {
      rejection(() => assertBindable(normalized({ host }), { keySet: false }), 'exposed-without-key', `${host} with no key`);
    }
  });

  it('allows a reachable address once the risk is accepted deliberately', () => {
    const settings = normalized({ host: '0.0.0.0', allowInsecureRemote: true });
    assert.equal(settings.host, '0.0.0.0');
    assert.equal(settings.allowInsecureRemote, true);
    assert.doesNotThrow(() => assertBindable(settings, { keySet: false }), 'the flag is the operator saying yes');
  });

  it('never fences a loopback bind, whatever the key state', () => {
    // `127.5.6.7` is still the loopback /8 and `[::1]` is the bracketed literal a
    // person may type: both mean "this machine", so a key is never required.
    for (const host of ['127.0.0.1', '127.5.6.7', '[::1]', '::ffff:127.0.0.1', 'localhost']) {
      const settings = normalized({ host });
      assert.equal(settings.host, host);
      for (const keySet of [false, true]) {
        assert.doesNotThrow(() => assertBindable(settings, { keySet }), `${host} is loopback, so keySet must not matter`);
      }
    }
  });

  it('allows a reachable address when a key is stored', () => {
    const exposed = normalized({ host: '192.168.1.10' });
    assert.equal(exposed.allowInsecureRemote, false, 'the key is the only reason this bind is servable');
    assert.doesNotThrow(() => assertBindable(exposed, { keySet: true }), 'a stored key is a valid escape');
    rejection(() => assertBindable(exposed, { keySet: false }), 'exposed-without-key', 'the same document with no key');
  });

  it('knows which literals are loopback', () => {
    for (const host of ['127.0.0.1', '127.1.2.3', '::1', '[::1]', 'localhost', 'LOCALHOST', '::ffff:127.0.0.1']) {
      assert.equal(isLoopbackHost(host), true, `${host} must read as loopback`);
    }
    for (const host of ['0.0.0.0', '::', '192.168.0.1', 'example.test', '']) {
      assert.equal(isLoopbackHost(host), false, `${host} must read as reachable`);
    }
  });
});

describe('dsh-remote-cua settings: persistence', () => {
  it('round-trips a stored document that only this user can read', async (t) => {
    const dir = tempDir();
    const settings = normalized({ port: 9000, env: { CUA_DEBUG: '1' }, logLevel: 'debug' });
    await saveSettings(dir, settings);
    const file = join(dir, SETTINGS_FILE);
    if (POSIX) {
      assert.equal(statSync(file).mode & 0o777, 0o600, 'settings.json must not be readable by other accounts');
    } else {
      t.diagnostic('POSIX file modes are not checked on win32');
    }
    const stored = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(stored.version, 1);
    assert.equal(stored.port, 9000);
    const { settings: loaded, warnings } = await loadSettings(dir, { defaults: defaults() });
    assert.deepEqual(warnings, []);
    assert.deepEqual(loaded, settings);
  });

  it('answers the defaults when nothing is stored yet', async () => {
    const base = defaults();
    const { settings, warnings } = await loadSettings(join(tempDir(), 'absent'), { defaults: base });
    assert.deepEqual(settings, base);
    assert.deepEqual(warnings, []);
  });

  it('heals a corrupt document back to the defaults and says why', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, SETTINGS_FILE), '{ this is not json', 'utf8');
    const base = defaults();
    const { settings, warnings } = await loadSettings(dir, { defaults: base });
    assert.deepEqual(settings, base);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /not valid JSON/u);
  });

  it('heals a document from another schema version', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, SETTINGS_FILE), JSON.stringify({ version: 2, port: 9000 }), 'utf8');
    const { settings, warnings } = await loadSettings(dir, { defaults: defaults() });
    assert.equal(settings.port, 8787);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /unknown schema/u);
  });

  it('heals a stored document whose fields are invalid', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, SETTINGS_FILE), JSON.stringify({ ...defaults(), port: 99_999 }), 'utf8');
    const { settings, warnings } = await loadSettings(dir, { defaults: defaults() });
    assert.equal(settings.port, 8787);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /rejected/u);
  });
});

describe('dsh-remote-cua settings: the API key', () => {
  it('writes, reads and clears a key that only this user can read', async (t) => {
    const dir = tempDir();
    await writeApiKey(dir, 'test-key-0123456789');
    if (POSIX) {
      assert.equal(statSync(apiKeyFilePath(dir)).mode & 0o777, 0o600, 'api-key.txt must not be readable by other accounts');
    } else {
      t.diagnostic('POSIX file modes are not checked on win32');
    }
    assert.equal(await readApiKey(dir), 'test-key-0123456789');
    await clearApiKey(dir);
    assert.equal(await readApiKey(dir), undefined);
    // Clearing twice is not an error: the panel's clear button is idempotent.
    await assert.doesNotReject(() => clearApiKey(dir));
  });

  it('answers undefined for a missing key file', async () => {
    assert.equal(await readApiKey(join(tempDir(), 'absent')), undefined);
  });

  it('generates a long random hex key', () => {
    const first = generateApiKey();
    const second = generateApiKey();
    assert.match(first, /^[0-9a-f]{64}$/u);
    assert.notEqual(first, second);
  });

  it('masks all but the last four characters', () => {
    assert.equal(keyHint('abcd1234f3a1'), '…f3a1');
    assert.equal(keyHint('0123456789'), '…6789');
    assert.equal(keyHint(undefined), null);
    assert.equal(keyHint(''), null);
  });
});

describe('dsh-remote-cua settings: advisories', () => {
  it('says nothing about a fully conventional configuration', () => {
    assert.deepEqual(warningsFor(defaults()), []);
  });

  it('reports the settings a person should reconsider', () => {
    const changed = normalized({ args: ['bin.js'], logLevel: 'debug', stateful: false, sessionTimeout: 1_000 });
    const codes = warningsFor(changed).map((warning) => warning.code);
    for (const code of ['unexpected-command', 'verbose-logs', 'stateless-sessions', 'short-session-timeout']) {
      assert.ok(codes.includes(code), `expected the ${code} advisory, got ${codes.join(', ')}`);
    }
    for (const warning of warningsFor(changed)) {
      assert.equal(typeof warning.message, 'string');
      assert.ok(warning.message.length > 0);
    }
  });

  it('warns that eliciting consent needs a client that can show forms', () => {
    const asked = normalized({ cuaConsent: 'elicit' });
    const warning = warningsFor(asked).find((entry) => entry.code === 'consent-needs-forms');
    assert.ok(warning, `expected consent-needs-forms, got ${warningsFor(asked).map((entry) => entry.code).join(', ')}`);
    assert.match(warning.message, /MCP client/u, 'the message must name who cannot answer');
    // The default is the quiet one: a working configuration says nothing.
    assert.equal(warningsFor(normalized({ cuaConsent: 'allow' })).some((entry) => entry.code === 'consent-needs-forms'), false);
  });

  it('warns when an explicit DSH_CUA_CONSENT entry overrides the setting', () => {
    const overridden = normalized({ cuaConsent: 'allow', env: { DSH_CUA_CONSENT: 'elicit' } });
    assert.ok(
      warningsFor(overridden).some((entry) => entry.code === 'consent-overridden'),
      'an env entry that disagrees with the setting must say that it wins',
    );
    const agreeing = normalized({ cuaConsent: 'allow', env: { DSH_CUA_CONSENT: 'allow' } });
    assert.equal(warningsFor(agreeing).some((entry) => entry.code === 'consent-overridden'), false);
    // Another DSH_CUA_ variable is not a consent override.
    const unrelated = normalized({ cuaConsent: 'allow', env: { DSH_CUA_WORKSPACE: 'C:/work' } });
    assert.equal(warningsFor(unrelated).some((entry) => entry.code === 'consent-overridden'), false);
  });
});

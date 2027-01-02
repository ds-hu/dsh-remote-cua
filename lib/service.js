/**
 * The one implementation of every operation this plugin offers.
 *
 * The management API (`lib/api.js`) and the model-facing tool (`lib/tool.js`)
 * are two thin adapters over this module, so a person in the panel and the
 * model in a conversation cannot drift apart: an operation exists once, with
 * one validation path and one set of failure codes.
 *
 * @module @ds-hu/dsh-remote-cua/lib/service
 */
import { dirname } from 'node:path';
import { GatewayError } from './gateway.js';
import {
  apiKeyFilePath,
  assertBindable,
  detectDshInstall,
  clearApiKey,
  defaultSettings,
  generateApiKey,
  keyHint,
  loadSettings,
  normalizeSettings,
  readApiKey,
  resolveDataDir,
  saveSettings,
  warningsFor,
  writeApiKey,
} from './settings.js';

/** Fields whose change makes a live listener serve something other than the settings say. */
const GATEWAY_FIELDS = [
  'serverName',
  'command',
  'args',
  'cwd',
  'env',
  'host',
  'port',
  'serverPath',
  'stateful',
  'sessionTimeout',
  'healthEndpoint',
  'logLevel',
  'cuaConsent',
];

/**
 * Create the service.
 * @param {{
 *   settings: object,
 *   gateway: object,
 *   logger?: (level: string, message: string) => void,
 *   dir?: string,
 *   env?: Record<string, string | undefined>,
 * }} options - the assembled parts.
 * @returns {object} the service.
 */
export function createService({ settings: initialSettings, gateway, logger, dir, env = process.env }) {
  /** Where settings and the key live. */
  const dataDir = dir ?? resolveDataDir({ env });
  /** Current settings; replaced wholesale so a reader never sees a half-applied patch. */
  let settings = { ...initialSettings };
  /** Problems found while loading the stored document; shown once, then cleared. */
  let loadWarnings = [];
  /** The tools the last successful probe listed. */
  let tools = [];

  /**
   * Report to the Host logger.
   * @param {string} level - `info` or `error`.
   * @param {string} message - the line.
   * @returns {void}
   */
  const report = (level, message) => {
    try {
      logger?.(level, `remote-cua: ${message}`);
    } catch {
      /* diagnostics must never break the panel */
    }
  };

  /**
   * The Harness version this Host runs, from the same installation discovery
   * the default command uses, so the panel cannot show a version for one install
   * beside a command from another.
   * @returns {string} the version, or `unknown`.
   */
  const dshVersion = () => detectDshInstall({ env }).version ?? 'unknown';

  /**
   * Whether the running listener still matches these settings.
   * @returns {boolean} true when a restart is needed to serve them.
   */
  const needsRestart = () => {
    const applied = gateway.appliedSettings();
    if (applied === null) return false;
    if (gateway.snapshot().state !== 'running') return false;
    return GATEWAY_FIELDS.some((field) => !sameValue(applied[field], settings[field]));
  };

  /**
   * The full state envelope both adapters answer with.
   *
   * `keySet` and `keyHint` are folded in here rather than in the gateway: the
   * key belongs to this plugin's data directory, and the supervisor is handed a
   * path, never a secret.
   * @returns {Promise<object>} the envelope.
   */
  const state = async () => {
    const key = await readApiKey(dataDir);
    const snapshot = gateway.snapshot();
    const warnings = [...warningsFor(settings), ...snapshot.warnings];
    // A busy port is the one thing the library may quietly change; say so rather
    // than showing a port the person never chose.
    //
    // The comparison is against the port the listener was *asked* for, not the
    // one the document asks for now: editing a port while the gateway runs is an
    // ordinary save whose own advisory is `restartRequired`, and reporting it as
    // a busy port would both be false and hide that the fix is a restart.
    const applied = gateway.appliedSettings();
    if (snapshot.state === 'running' && snapshot.port !== null && applied !== null
      && applied.port !== 0 && applied.port !== snapshot.port) {
      warnings.push({
        code: 'port-reassigned',
        message: `port ${applied.port} was busy, so the gateway bound ${snapshot.port} instead`,
      });
    }
    return {
      ok: true,
      gateway: {
        ...snapshot,
        warnings,
        keySet: key !== undefined,
        keyHint: keyHint(key),
      },
      settings,
      restartRequired: needsRestart(),
      meta: {
        dshVersion: dshVersion(),
        node: process.version,
        platform: process.platform,
        dshHome: dirname(dataDir),
        dataDir,
        defaults: defaultSettings({ env }),
        tools,
        loadWarnings,
      },
      logs: gateway.logs(),
    };
  };

  /**
   * Start the endpoint.
   * @returns {Promise<object>} the state envelope.
   * @throws {GatewayError|Error} with a stable code.
   */
  const start = async () => {
    const key = await readApiKey(dataDir);
    assertBindable(settings, { keySet: key !== undefined });
    loadWarnings = [];
    await gateway.start(settings, {
      apiKeyFile: key === undefined ? undefined : apiKeyFilePath(dataDir),
      logLimit: settings.logLimit,
    });
    tools = [];
    return state();
  };

  /**
   * Stop the endpoint.
   * @returns {Promise<object>} the state envelope.
   */
  const stop = async () => {
    await gateway.stop({ logLimit: settings.logLimit });
    tools = [];
    return state();
  };

  /**
   * Restart the endpoint with the current settings.
   * @returns {Promise<object>} the state envelope.
   */
  const restart = async () => {
    const key = await readApiKey(dataDir);
    assertBindable(settings, { keySet: key !== undefined });
    await gateway.restart(settings, {
      apiKeyFile: key === undefined ? undefined : apiKeyFilePath(dataDir),
      logLimit: settings.logLimit,
    });
    tools = [];
    return state();
  };

  /**
   * Apply a partial settings document and store it.
   *
   * A live endpoint is deliberately left running: settings that only take
   * effect on the next start are reported as `restartRequired` so the person
   * decides when to interrupt a remote client.
   * @param {unknown} patch - partial settings.
   * @returns {Promise<{ settings: object, restartRequired: boolean, state: object }>} the outcome.
   * @throws {Error} with code `invalid-field` when a value is rejected, or
   *   `exposed-without-key` when the patch would offer the desktop to other
   *   machines with no key stored.
   */
  const updateSettings = async (patch) => {
    const next = normalizeSettings(patch, { base: settings });
    // The exposure rule needs the key state, and this is the layer that owns it:
    // binding a reachable address is allowed exactly when the endpoint will ask
    // for a key, so the panel can satisfy its own advice — set a key, then bind.
    const key = await readApiKey(dataDir);
    assertBindable(next, { keySet: key !== undefined });
    await saveSettings(dataDir, next);
    settings = next;
    gateway.setLogLimit(next.logLimit);
    return { settings: next, restartRequired: needsRestart(), state: await state() };
  };

  /**
   * Prove the endpoint answers MCP, and remember what it listed.
   * @returns {Promise<{ probe: object, state: object }>} the probe result and the envelope.
   */
  const probe = async () => {
    const key = await readApiKey(dataDir);
    const result = await gateway.probe({ apiKey: key });
    if (result.ok) tools = result.tools;
    return { probe: { ...result, checkedAt: Date.now() }, state: await state() };
  };

  /* ================================================================ */
  /* API key                                                           */
  /* ================================================================ */

  /**
   * Presence facts for the key, never the value.
   * @returns {Promise<{ keySet: boolean, keyHint: string|null }>} the facts.
   */
  const keyState = async () => {
    const key = await readApiKey(dataDir);
    return { keySet: key !== undefined, keyHint: keyHint(key) };
  };

  /**
   * Store a key: the given one, or a fresh random one.
   * @param {unknown} [value] - an explicit key.
   * @returns {Promise<{ keySet: boolean, keyHint: string|null, value?: string }>} the outcome, with the key when generated.
   */
  const setKey = async (value) => {
    let key;
    if (value === undefined || value === null) {
      key = generateApiKey();
    } else {
      if (typeof value !== 'string') throw new GatewayError('invalid-field', 'the API key must be a string', { field: 'key' });
      key = value.trim();
      if (key.length < 8) throw new GatewayError('invalid-field', 'the API key must be at least 8 characters', { field: 'key' });
      if (/\s/u.test(key)) throw new GatewayError('invalid-field', 'the API key may not contain whitespace', { field: 'key' });
    }
    await writeApiKey(dataDir, key);
    return { keySet: true, keyHint: keyHint(key), value: key };
  };

  /**
   * Reveal the stored key. The panel calls this only on an explicit click.
   * @returns {Promise<{ keySet: boolean, keyHint: string|null, value?: string }>} the key when one is stored.
   */
  const revealKey = async () => {
    const key = await readApiKey(dataDir);
    if (key === undefined) return { keySet: false, keyHint: null };
    return { keySet: true, keyHint: keyHint(key), value: key };
  };

  /**
   * Forget the stored key.
   * @returns {Promise<{ keySet: false }>} the outcome.
   */
  const removeKey = async () => {
    await clearApiKey(dataDir);
    return { keySet: false };
  };

  /* ================================================================ */
  /* client snippets                                                   */
  /* ================================================================ */

  /**
   * Ready-to-paste client configurations, with the current key.
   *
   * These are the panel's "connect a client" affordance: the shapes differ per
   * client, so they are built here rather than assembled in the browser.
   * @returns {Promise<{ clients: { id: string, label: string, language: string, config: string }[] }>} the snippets.
   */
  const clients = async () => {
    const key = await readApiKey(dataDir);
    const snapshot = gateway.snapshot();
    const url = snapshot.url ?? `http://${settings.host}:${settings.port}/${settings.serverPath}/mcp`;
    const headers = key === undefined ? undefined : { Authorization: `Bearer ${key}` };
    const serverName = settings.serverName;

    const claude = {
      mcpServers: {
        [serverName]: { type: 'http', url, ...(headers === undefined ? {} : { headers }) },
      },
    };
    const generic = {
      mcpServers: {
        [serverName]: { type: 'streamableHttp', url, ...(headers === undefined ? {} : { headers }) },
      },
    };
    const codex = [
      `[mcp_servers.${serverName}]`,
      `url = "${url}"`,
      ...(headers === undefined ? [] : [`http_headers = { Authorization = "Bearer ${key}" }`]),
      '',
    ].join('\n');

    return {
      clients: [
        { id: 'claude-code', label: 'Claude Code (.mcp.json)', language: 'json', config: `${JSON.stringify(claude, null, 2)}\n` },
        { id: 'codex', label: 'Codex (config.toml)', language: 'toml', config: codex },
        { id: 'generic', label: 'Other clients (mcpServers)', language: 'json', config: `${JSON.stringify(generic, null, 2)}\n` },
      ],
    };
  };

  return {
    state,
    start,
    stop,
    restart,
    updateSettings,
    probe,
    key: {
      describe: keyState,
      set: setKey,
      reveal: revealKey,
      clear: removeKey,
    },
    clients,
    /** The current settings. @returns {object} a copy. */
    settings: () => ({ ...settings }),
    /** The discovered defaults, for the panel's reset control. @returns {object} a copy. */
    defaults: () => defaultSettings({ env }),
    /** Where settings and the key are stored. @returns {string} the directory. */
    dataDir: () => dataDir,
    /** Empty the log ring. @returns {void} */
    clearLogs: () => {
      gateway.clearLogs();
      report('info', 'the log was cleared');
    },
    /** The captured log lines. @returns {object[]} oldest first. */
    logs: () => gateway.logs(),
    /**
     * Adopt a settings document loaded from disk.
     * @param {object} stored - the loaded settings.
     * @param {string[]} warnings - problems found while loading.
     * @returns {void}
     */
    adopt: (stored, warnings = []) => {
      settings = { ...stored };
      loadWarnings = warnings;
    },
  };
}

/**
 * Load and adopt the stored settings.
 * @param {object} service - a service created with `createService`.
 * @param {{ env?: Record<string, string | undefined> }} [options] - environment.
 * @returns {Promise<object>} the service, for chaining.
 */
export async function hydrateService(service, { env = process.env } = {}) {
  const { settings, warnings } = await loadSettings(service.dataDir(), { defaults: defaultSettings({ env }) });
  service.adopt(settings, warnings);
  return service;
}

/**
 * Compare two settings values structurally, for restart detection.
 * @param {unknown} left - one value.
 * @param {unknown} right - the other.
 * @returns {boolean} true when they are the same.
 */
function sameValue(left, right) {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((entry, index) => sameValue(entry, right[index]));
  }
  if (typeof left === 'object' && left !== null && typeof right === 'object' && right !== null && !Array.isArray(left) && !Array.isArray(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every((key) => sameValue(left[key], right[key]));
  }
  return false;
}

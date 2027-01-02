/**
 * The gateway's settings: detection, validation, and disk persistence.
 *
 * Settings are *runtime state*, not profile configuration. They live under
 * `$DSH_HOME/remote-cua/` and are edited from the plugin's page, so saving one
 * never rewrites the user's profile patch and never restarts the plugin under a
 * live endpoint. The Loader row supplies no `config`; every default here is
 * discovered from the running Host.
 *
 * @module @ds-hu/dsh-remote-cua/lib/settings
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Schema marker. A stored document with another major is re-seeded from defaults. */
export const SETTINGS_VERSION = 1;

/** Directory name under the Harness home that holds this plugin's state. */
export const DATA_DIR_NAME = 'remote-cua';

/** Stored settings file name. */
export const SETTINGS_FILE = 'settings.json';

/** Stored API key file name, handed to supergateway as `apiKeyFile`. */
export const API_KEY_FILE = 'api-key.txt';

/** Default listen port. Not 8000: supergateway's own default collides with other tools. */
export const DEFAULT_PORT = 8787;

/** Default `mcpServers` key, which also becomes the URL's first path segment. */
export const DEFAULT_SERVER_NAME = 'cua-mcp';

/** Default health endpoint path. */
export const DEFAULT_HEALTH_ENDPOINT = '/healthz';

/** The profile this plugin exposes by default. A shipped DSH profile, not part of this bundle. */
export const DEFAULT_PROFILE = 'cua-mcp';

/** Allowed log levels. */
export const LOG_LEVELS = ['debug', 'info', 'none'];

/**
 * Consent modes the served `cua-mcp` profile accepts (`DSH_CUA_CONSENT`):
 * `allow` approves application access and system mouse/keyboard control for
 * the connection; `elicit` asks the connected MCP client to show an approval
 * form, which only some clients can display.
 */
export const CUA_CONSENT_MODES = ['allow', 'elicit'];

/**
 * Default consent mode.
 *
 * `allow`, because the clients this gateway exists for — remote MCP clients,
 * including DeepSeek Harness's own — initialize with no form-elicitation
 * capability, and the `cua-mcp` profile refuses every application and input
 * request it cannot ask about. A gateway whose every useful call fails with
 * "the connected MCP client does not support form elicitation" is not a
 * working gateway. The access control is the endpoint's bind address and API
 * key; this is the operator's standing approval of what the endpoint does.
 */
export const DEFAULT_CUA_CONSENT = 'allow';

/** Largest accepted log ring-buffer size. */
export const MAX_LOG_LIMIT = 2000;

/** One rejected settings value, carrying the machine code the panel localizes. */
export class SettingsError extends Error {
  /**
   * @param {string} code - stable machine token.
   * @param {string} message - English explanation.
   * @param {Record<string, unknown>} [params] - values for the panel's translation.
   */
  constructor(code, message, params) {
    super(message);
    this.name = 'SettingsError';
    this.code = code;
    if (params !== undefined) this.params = params;
  }
}

/**
 * Resolve this plugin's data directory.
 *
 * `DSH_HOME` is a launcher *input*, so a Host started with a custom home has it
 * in `process.env`, and one started with the default home does not — where the
 * default is exactly what this falls back to. The third source covers a home the
 * environment does not name: a profile-installed bundle physically lives under
 * `<home>/profiles/<name>/node_modules/…`, so the layout itself says where the
 * home is.
 *
 * @param {{ env?: Record<string, string | undefined>, moduleUrl?: string }} [options] - sources to read.
 * @returns {string} absolute directory path.
 */
export function resolveDataDir({ env = process.env, moduleUrl = import.meta.url } = {}) {
  const configured = env.DSH_HOME?.trim();
  if (configured !== undefined && configured.length > 0) return join(configured, DATA_DIR_NAME);
  const inferred = homeFromProfileLayout(moduleUrl);
  if (inferred !== null) return join(inferred, DATA_DIR_NAME);
  return join(homedir(), '.dsh', DATA_DIR_NAME);
}

/**
 * Find the Harness home from this package's own location inside a profile.
 * @param {string} moduleUrl - `import.meta.url` of any module in this package.
 * @returns {string|null} the home, or null when this package is not profile-installed.
 */
function homeFromProfileLayout(moduleUrl) {
  let dir;
  try {
    dir = dirname(fileURLToPath(moduleUrl));
  } catch {
    return null;
  }
  for (let depth = 0; depth < 10; depth += 1) {
    if (basename(dir) === 'profiles') return dirname(dir);
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * Locate the `dsh` installation this Host runs from.
 *
 * Three sources, most specific first: a profile-launched Harness exports
 * `DSH_INSTALL_DIR`; a disk launch runs `<install>/lib/bin.js` as `process.argv[1]`
 * (the profile boots in that very process, so the path is the same launcher);
 * and an installation that names itself in its manifest confirms the guess.
 * Supervising `node <install>/lib/bin.js` avoids every Windows `.cmd` shim
 * quirk a bare `dsh` command would introduce.
 *
 * @param {{ env?: Record<string, string | undefined>, argv?: string[], execPath?: string }} [options] - sources.
 * @returns {{ installDir: string|null, binPath: string|null, version: string|null, source: 'env'|'argv'|null }} the installation.
 */
export function detectDshInstall({ env = process.env, argv = process.argv, execPath = process.execPath } = {}) {
  const fromEnv = env.DSH_INSTALL_DIR?.trim();
  if (fromEnv !== undefined && fromEnv.length > 0) {
    return {
      installDir: fromEnv,
      binPath: join(fromEnv, 'lib', 'bin.js'),
      version: readDshVersion(fromEnv),
      source: 'env',
    };
  }
  const entry = argv[1];
  if (typeof entry === 'string' && entry.length > 0) {
    const candidate = join(dirname(entry), '..');
    if (existsSync(join(candidate, 'package.json')) && readPackageName(candidate) === '@deepseek-ai/dsh') {
      return {
        installDir: candidate,
        binPath: entry,
        version: readDshVersion(candidate),
        source: 'argv',
      };
    }
  }
  return { installDir: null, binPath: null, version: null, source: null };
}

/**
 * Read the version from an installation's manifest.
 * @param {string} installDir - the installation root.
 * @returns {string|null} the version.
 */
function readDshVersion(installDir) {
  try {
    const document = JSON.parse(readFileSync(join(installDir, 'package.json'), 'utf8'));
    return typeof document.version === 'string' ? document.version : null;
  } catch {
    return null;
  }
}

/**
 * Read a package manifest's name.
 * @param {string} dir - package root.
 * @returns {string|null} the name.
 */
function readPackageName(dir) {
  try {
    const document = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    return typeof document.name === 'string' ? document.name : null;
  } catch {
    return null;
  }
}

/**
 * The `dsh` executable to supervise, as far as this Host can tell.
 * @param {{ env?: Record<string, string | undefined>, argv?: string[], execPath?: string }} [options] - sources.
 * @returns {{ command: string, args: string[] }} the detected stdio command.
 */
export function detectDshCommand({ env = process.env, argv = process.argv, execPath = process.execPath } = {}) {
  const install = detectDshInstall({ env, argv, execPath });
  if (install.binPath !== null) {
    return { command: execPath, args: [install.binPath, '--profile', DEFAULT_PROFILE] };
  }
  return { command: 'dsh', args: ['--profile', DEFAULT_PROFILE] };
}

/**
 * The settings a fresh install starts from.
 * @param {{ env?: Record<string, string | undefined>, argv?: string[], execPath?: string }} [options] - sources.
 * @returns {object} a complete settings document.
 */
export function defaultSettings({ env = process.env, argv = process.argv, execPath = process.execPath } = {}) {
  const { command, args } = detectDshCommand({ env, argv, execPath });
  return {
    version: SETTINGS_VERSION,
    serverName: DEFAULT_SERVER_NAME,
    command,
    args,
    cwd: '',
    // Empty: the stdio server inherits this Host's environment, which already
    // carries DSH_HOME. Copying it here would freeze a path that may move.
    env: {},
    host: '127.0.0.1',
    port: DEFAULT_PORT,
    serverPath: DEFAULT_SERVER_NAME,
    stateful: true,
    // One stdio process per session, kept warm: `cua_run_code` variables and
    // application objects only survive inside one process.
    sessionTimeout: 600_000,
    healthEndpoint: DEFAULT_HEALTH_ENDPOINT,
    logLevel: 'info',
    logLimit: 200,
    cuaConsent: DEFAULT_CUA_CONSENT,
    autostart: false,
    allowInsecureRemote: false,
  };
}

/**
 * Whether an address keeps the endpoint on this machine only.
 *
 * Used to decide whether an API key is mandatory. It is deliberately a literal
 * check rather than a DNS lookup: a name that resolves to this machine still
 * reads as remote, which errs toward demanding a key.
 * @param {string} host - the configured bind address.
 * @returns {boolean} true for loopback literals.
 */
export function isLoopbackHost(host) {
  const value = String(host).trim().toLowerCase().replace(/^\[|\]$/gu, '');
  if (value === 'localhost' || value === '::1' || value === '0:0:0:0:0:0:0:1') return true;
  if (value === '::ffff:127.0.0.1') return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(value);
}

/**
 * Whether a value is a plain object (not an array, not null).
 * @param {unknown} value - candidate.
 * @returns {boolean} true for plain objects.
 */
function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validate and normalize one settings document.
 *
 * Unrecognized keys are dropped rather than stored: a stored document is read
 * back by later versions, and silent unknown state is what makes such a file
 * drift. A rejected value raises instead of falling back, so the panel can tell
 * a person exactly which field is wrong.
 *
 * This function answers "is this document well formed", not "may it be served":
 * the exposure rule depends on whether a key is stored, which is a fact about
 * the data directory rather than about the document. Callers that act on the
 * settings — saving them, starting, restarting — pass that fact to
 * {@link assertBindable}, so a remote bind saved beside a key is legitimate
 * while the same bind without one is refused.
 *
 * @param {unknown} input - candidate settings, usually a partial document.
 * @param {{ base?: object }} [options] - `base` supplies values the input omits.
 * @returns {object} a complete, normalized settings document.
 * @throws {SettingsError} when any provided value is invalid.
 */
export function normalizeSettings(input, { base } = {}) {
  const seed = base !== undefined ? base : defaultSettings();
  const candidate = input ?? {};
  if (!isObject(candidate)) {
    throw new SettingsError('invalid-settings', 'settings must be a JSON object');
  }
  const merged = { ...seed, ...candidate };
  const settings = { ...seed, version: SETTINGS_VERSION };

  settings.serverName = requireServerName(merged.serverName);
  settings.command = requireNonEmptyString(merged.command, 'command');
  settings.args = requireStringList(merged.args, 'args');
  settings.cwd = optionalDirectory(merged.cwd);
  settings.env = normalizeEnv(merged.env);
  settings.host = requireHost(merged.host);
  settings.port = requireInteger(merged.port, 'port', 0, 65_535);
  settings.serverPath = optionalPathSegment(merged.serverPath);
  settings.stateful = requireBoolean(merged.stateful, 'stateful');
  settings.sessionTimeout = requireInteger(merged.sessionTimeout, 'sessionTimeout', 1_000, 86_400_000);
  settings.healthEndpoint = requireHealthEndpoint(merged.healthEndpoint);
  settings.logLevel = requireEnum(merged.logLevel, 'logLevel', LOG_LEVELS);
  settings.logLimit = requireInteger(merged.logLimit, 'logLimit', 1, MAX_LOG_LIMIT);
  settings.cuaConsent = requireEnum(merged.cuaConsent, 'cuaConsent', CUA_CONSENT_MODES);
  settings.autostart = requireBoolean(merged.autostart, 'autostart');
  settings.allowInsecureRemote = requireBoolean(merged.allowInsecureRemote, 'allowInsecureRemote');

  return settings;
}

/**
 * Refuse an endpoint that other machines can reach without a key.
 *
 * This is the plugin's one hard safety rule. A gateway serving `cua_run_code`
 * controls this desktop: anyone who reaches the port can move the mouse and
 * read the screen. `allowInsecureRemote` is the deliberate escape hatch.
 *
 * @param {object} settings - normalized settings.
 * @param {{ keySet?: boolean }} [state] - whether an API key is stored.
 * @returns {void}
 * @throws {SettingsError} with code `exposed-without-key`.
 */
export function assertBindable(settings, { keySet = false } = {}) {
  if (isLoopbackHost(settings.host)) return;
  if (settings.allowInsecureRemote === true) return;
  if (keySet) return;
  throw new SettingsError(
    'exposed-without-key',
    `binding ${settings.host} would offer remote control of this computer to every client that reaches the port; `
      + 'set an API key first, or enable allowInsecureRemote to accept that risk',
    { host: settings.host },
  );
}

/**
 * Readable settings problems that do not stop a start.
 * @param {object} settings - normalized settings.
 * @returns {{ code: string, message: string }[]} advisories for the panel.
 */
export function warningsFor(settings) {
  const warnings = [];
  const arguments_ = settings.args.join(' ');
  if (!arguments_.includes(`--profile ${DEFAULT_PROFILE}`)) {
    warnings.push({
      code: 'unexpected-command',
      message: `the stdio command does not name the ${DEFAULT_PROFILE} profile; the endpoint will serve whatever it starts`,
    });
  }
  if (settings.sessionTimeout < 60_000) {
    warnings.push({
      code: 'short-session-timeout',
      message: 'a session idle timeout under one minute ends the computer-use process between client turns',
    });
  }
  if (settings.stateful !== true) {
    warnings.push({
      code: 'stateless-sessions',
      message: 'without stateful sessions each request may start a fresh process, so cua_run_code loses its variables between calls',
    });
  }
  if (settings.logLevel === 'debug') {
    warnings.push({
      code: 'verbose-logs',
      message: 'debug logging records every JSON-RPC message, which can hold program output',
    });
  }
  if (settings.cuaConsent === 'elicit') {
    warnings.push({
      code: 'consent-needs-forms',
      message: 'consent mode "elicit" asks the MCP client to display an approval form; clients that cannot (DeepSeek Harness\'s own MCP client included) are refused every application and system-input request',
    });
  }
  const consentFromEnv = Object.hasOwn(settings.env, 'DSH_CUA_CONSENT') ? settings.env.DSH_CUA_CONSENT : undefined;
  if (consentFromEnv !== undefined && consentFromEnv !== settings.cuaConsent) {
    warnings.push({
      code: 'consent-overridden',
      message: `the extra environment sets DSH_CUA_CONSENT=${consentFromEnv}, which overrides the consent setting ${settings.cuaConsent} for the served process`,
    });
  }
  return warnings;
}

/* ================================================================ */
/* field validators                                                  */
/* ================================================================ */

/**
 * @param {unknown} value - candidate.
 * @returns {string} the server name.
 */
function requireServerName(value) {
  const name = requireNonEmptyString(value, 'serverName');
  if (!/^[A-Za-z0-9._-]{1,64}$/u.test(name)) {
    throw new SettingsError('invalid-field', 'serverName may hold letters, digits, ".", "_" and "-" only, 1 to 64 characters', { field: 'serverName' });
  }
  return name;
}

/**
 * @param {unknown} value - candidate.
 * @param {string} field - field name for the message.
 * @returns {string} a non-empty string.
 */
function requireNonEmptyString(value, field) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new SettingsError('invalid-field', `${field} must be a non-empty string`, { field });
  }
  return value.trim();
}

/**
 * @param {unknown} value - candidate.
 * @param {string} field - field name for the message.
 * @returns {string[]} the argument list.
 */
function requireStringList(value, field) {
  if (!Array.isArray(value)) {
    throw new SettingsError('invalid-field', `${field} must be an array of strings`, { field });
  }
  return value.map((entry) => {
    if (typeof entry !== 'string') {
      throw new SettingsError('invalid-field', `${field} must be an array of strings`, { field });
    }
    if (entry.includes('\0')) {
      throw new SettingsError('invalid-field', `${field} may not contain a NUL character`, { field });
    }
    return entry;
  });
}

/**
 * An absolute directory or the empty string.
 * @param {unknown} value - candidate.
 * @returns {string} the normalized directory.
 */
function optionalDirectory(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') {
    throw new SettingsError('invalid-field', 'cwd must be a string', { field: 'cwd' });
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return '';
  if (!isAbsolute(trimmed)) {
    throw new SettingsError('invalid-field', 'cwd must be an absolute path', { field: 'cwd' });
  }
  return trimmed;
}

/**
 * Extra environment for the stdio server. Empty values mean "unset", which is
 * how a cleared field in the panel reads.
 * @param {unknown} value - candidate.
 * @returns {Record<string, string>} the environment.
 */
function normalizeEnv(value) {
  if (value === undefined || value === null) return {};
  if (!isObject(value)) {
    throw new SettingsError('invalid-field', 'env must be an object of string values', { field: 'env' });
  }
  const env = {};
  for (const [name, raw] of Object.entries(value)) {
    if (!/^[^=\0]+$/u.test(name)) {
      throw new SettingsError('invalid-field', `the environment name "${name}" may not contain "=" or NUL`, { field: 'env' });
    }
    if (typeof raw !== 'string') {
      throw new SettingsError('invalid-field', `the environment value of "${name}" must be a string`, { field: 'env' });
    }
    if (raw.includes('\0')) {
      throw new SettingsError('invalid-field', `the environment value of "${name}" may not contain NUL`, { field: 'env' });
    }
    if (raw.length === 0) continue;
    env[name] = raw;
  }
  return env;
}

/**
 * @param {unknown} value - candidate.
 * @returns {string} the bind address.
 */
function requireHost(value) {
  const host = requireNonEmptyString(value, 'host');
  if (/\s/u.test(host)) {
    throw new SettingsError('invalid-field', 'host may not contain whitespace', { field: 'host' });
  }
  return host;
}

/**
 * @param {unknown} value - candidate.
 * @param {string} field - field name for the message.
 * @param {number} min - smallest accepted value.
 * @param {number} max - largest accepted value.
 * @returns {number} the integer.
 */
function requireInteger(value, field, min, max) {
  const number = typeof value === 'string' && value.trim().length > 0 ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isInteger(number) || number < min || number > max) {
    throw new SettingsError('invalid-field', `${field} must be an integer from ${min} to ${max}`, { field });
  }
  return number;
}

/**
 * @param {unknown} value - candidate.
 * @param {string} field - field name for the message.
 * @returns {boolean} the flag.
 */
function requireBoolean(value, field) {
  if (typeof value !== 'boolean') {
    throw new SettingsError('invalid-field', `${field} must be true or false`, { field });
  }
  return value;
}

/**
 * @param {unknown} value - candidate.
 * @param {string} field - field name for the message.
 * @param {readonly string[]} allowed - accepted tokens.
 * @returns {string} the token.
 */
function requireEnum(value, field, allowed) {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw new SettingsError('invalid-field', `${field} must be one of ${allowed.join(', ')}`, { field });
  }
  return value;
}

/**
 * A URL path segment or the empty string. Empty lets supergateway choose.
 * @param {unknown} value - candidate.
 * @returns {string} the segment, without slashes.
 */
function optionalPathSegment(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') {
    throw new SettingsError('invalid-field', 'serverPath must be a string', { field: 'serverPath' });
  }
  const trimmed = value.trim().replace(/^\/+|\/+$/gu, '');
  if (trimmed.length === 0) return '';
  if (!/^[A-Za-z0-9._~-]+(\/[A-Za-z0-9._~-]+)*$/u.test(trimmed)) {
    throw new SettingsError('invalid-field', 'serverPath may hold letters, digits, ".", "_", "~" and "-" within one or more "/"-separated segments', { field: 'serverPath' });
  }
  return trimmed;
}

/**
 * @param {unknown} value - candidate.
 * @returns {string} the health path, always slash-prefixed.
 */
function requireHealthEndpoint(value) {
  if (typeof value !== 'string') {
    throw new SettingsError('invalid-field', 'healthEndpoint must be a string', { field: 'healthEndpoint' });
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return DEFAULT_HEALTH_ENDPOINT;
  const withSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  if (!/^\/[A-Za-z0-9._~/-]*$/u.test(withSlash)) {
    throw new SettingsError('invalid-field', 'healthEndpoint must be an absolute URL path', { field: 'healthEndpoint' });
  }
  return withSlash;
}

/* ================================================================ */
/* persistence                                                       */
/* ================================================================ */

/**
 * Read the stored settings, healing anything unusable back to defaults.
 *
 * A boot must not fail on a corrupt file: the panel is the only repair surface,
 * and it needs the Host to be up. Every healed field is reported as a warning
 * so the panel can say what happened.
 *
 * @param {string} dir - data directory.
 * @param {{ defaults?: object }} [options] - base to merge over.
 * @returns {Promise<{ settings: object, warnings: string[] }>} restored settings.
 */
export async function loadSettings(dir, { defaults } = {}) {
  const base = defaults ?? defaultSettings();
  const warnings = [];
  let raw;
  try {
    raw = await readFile(join(dir, SETTINGS_FILE), 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      warnings.push(`could not read ${SETTINGS_FILE}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return { settings: { ...base }, warnings };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    warnings.push(`${SETTINGS_FILE} is not valid JSON, so the defaults are in use: ${error instanceof Error ? error.message : String(error)}`);
    return { settings: { ...base }, warnings };
  }
  if (!isObject(parsed) || parsed.version !== SETTINGS_VERSION) {
    warnings.push(`${SETTINGS_FILE} has an unknown schema, so the defaults are in use`);
    return { settings: { ...base }, warnings };
  }
  try {
    return { settings: normalizeSettings(parsed, { base }), warnings };
  } catch (error) {
    warnings.push(`${SETTINGS_FILE} was rejected (${error instanceof Error ? error.message : String(error)}), so the defaults are in use`);
    return { settings: { ...base }, warnings };
  }
}

/**
 * Write the settings atomically, readable by this user only.
 *
 * A rename keeps a crash from leaving a half-written document behind, and the
 * mode keeps the listen address and command out of other accounts' reach: on a
 * shared machine they describe how to reach the desktop.
 *
 * @param {string} dir - data directory.
 * @param {object} settings - normalized settings.
 * @returns {Promise<void>} resolves once stored.
 */
export async function saveSettings(dir, settings) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const target = join(dir, SETTINGS_FILE);
  const temporary = join(dirname(target), `.${SETTINGS_FILE}.${process.pid}.tmp`);
  await writeFile(temporary, `${JSON.stringify(settings, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  await rename(temporary, target);
}

/**
 * Read the stored API key.
 * @param {string} dir - data directory.
 * @returns {Promise<string|undefined>} the key, or undefined when unset.
 */
export async function readApiKey(dir) {
  try {
    const raw = await readFile(join(dir, API_KEY_FILE), 'utf8');
    const key = raw.trim();
    return key.length > 0 ? key : undefined;
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * Store an API key.
 * @param {string} dir - data directory.
 * @param {string} key - the key to store.
 * @returns {Promise<void>} resolves once stored.
 */
export async function writeApiKey(dir, key) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(dir, API_KEY_FILE), `${key}\n`, { encoding: 'utf8', mode: 0o600 });
}

/**
 * Remove the stored API key.
 * @param {string} dir - data directory.
 * @returns {Promise<void>} resolves once removed.
 */
export async function clearApiKey(dir) {
  await rm(join(dir, API_KEY_FILE), { force: true });
}

/**
 * Generate a fresh API key.
 *
 * 32 random bytes as hex: long enough that nobody guesses it, and short enough
 * to paste into a client's headers by hand.
 * @returns {string} the key.
 */
export function generateApiKey() {
  return randomBytes(32).toString('hex');
}

/**
 * The masked form the panel shows before a reveal.
 * @param {string|undefined} key - the stored key.
 * @returns {string|null} the last four characters behind an ellipsis, or null.
 */
export function keyHint(key) {
  if (key === undefined || key.length === 0) return null;
  return `…${key.slice(-4)}`;
}

/**
 * Path of the API key file, as supergateway's `apiKeyFile` wants it.
 * @param {string} dir - data directory.
 * @returns {string} absolute path.
 */
export function apiKeyFilePath(dir) {
  return join(dir, API_KEY_FILE);
}

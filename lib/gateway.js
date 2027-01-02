/**
 * The gateway supervisor.
 *
 * `supergateway` is used as a **library**, in the Harness Host's own process:
 * `startSupergateway()` turns the flags a command line would take into a live
 * listener, reports the address it bound, answers `status()`, and stops every
 * stdio child on `close()`. Nothing is shelled out, so a Windows path with
 * spaces and a quoted argument cannot be mangled between here and the server,
 * and there is no second process to look after.
 *
 * The gateway lives and dies with this plugin: unloading the bundle, or stopping
 * it from the panel, ends the endpoint.
 *
 * @module @ds-hu/dsh-remote-cua/lib/gateway
 */
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Longest captured log line, in characters. */
const MAX_LOG_TEXT = 4000;

/** Timeout for one probe round trip. */
const PROBE_TIMEOUT_MS = 15_000;

/** Protocol revision the probe asks for. */
const PROBE_PROTOCOL = '2025-06-18';

/** Something the gateway could not do, carrying the panel's machine code. */
export class GatewayError extends Error {
  /**
   * @param {string} code - stable machine token.
   * @param {string} message - English explanation.
   * @param {Record<string, unknown>} [params] - values the panel interpolates.
   * @param {Error} [cause] - the underlying failure.
   */
  constructor(code, message, params, cause) {
    super(message);
    this.name = 'GatewayError';
    this.code = code;
    if (params !== undefined) this.params = params;
    if (cause !== undefined) this.cause = cause;
  }
}

/**
 * Cached library resolution. A failed import is not cached, so a repaired
 * installation is picked up without a restart.
 */
let cachedLibrary;

/**
 * Load `supergateway`'s library face.
 *
 * Its version is read from the resolved package document rather than assumed:
 * the panel shows it, and `supergateway` adds flags between minor versions, so
 * reporting the wrong one would mislead a person reading the panel.
 *
 * @returns {Promise<{ startSupergateway: Function, configOf: Function, version: string, source: string }>} the library.
 * @throws {GatewayError} with code `supergateway-missing`.
 */
export async function resolveSupergateway() {
  if (cachedLibrary !== undefined) return cachedLibrary;
  let module;
  try {
    module = await import('supergateway');
  } catch (error) {
    throw new GatewayError(
      'supergateway-missing',
      'the supergateway package is not installed next to this plugin, so no endpoint can be served; '
        + 'reinstall the bundle so its dependency is fetched',
      undefined,
      error instanceof Error ? error : undefined,
    );
  }
  if (typeof module.startSupergateway !== 'function') {
    throw new GatewayError(
      'supergateway-missing',
      'the installed supergateway package does not export startSupergateway(); a version older than 4.5.0 cannot be used as a library',
    );
  }
  cachedLibrary = {
    startSupergateway: module.startSupergateway,
    configOf: module.configOf,
    version: readPackageVersion(),
    source: 'module',
  };
  return cachedLibrary;
}

/**
 * Read the installed `supergateway` version, or `unknown`.
 * @returns {string} the version.
 */
function readPackageVersion() {
  try {
    const require = createRequire(import.meta.url);
    const entry = require.resolve('supergateway');
    let dir = dirname(entry);
    for (let depth = 0; depth < 6; depth += 1) {
      try {
        const document = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
        if (document.name === 'supergateway' && typeof document.version === 'string') return document.version;
      } catch {
        /* keep walking: the entry may sit in dist/ under the package root */
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    /* an unreadable manifest is not worth failing a start over */
  }
  return 'unknown';
}

/**
 * Build the flags `startSupergateway()` takes for these settings.
 *
 * Everything about *this server* goes into the inline config's `mcpServers`
 * entry, because a flag given beside a config is a gateway-wide flag and
 * supergateway refuses a server flag there. `apiKeyFile` is the one credential
 * input, so the key never travels in an argument list or in this JSON.
 *
 * @param {object} settings - normalized settings.
 * @param {string|undefined} apiKeyFile - absolute path of the key file, when one is stored.
 * @returns {object} flags for `startSupergateway()`.
 */
export function gatewayFlags(settings, apiKeyFile) {
  const server = {
    command: settings.command,
    args: [...settings.args],
    stateful: settings.stateful,
    sessionTimeout: settings.sessionTimeout,
  };
  if (settings.cwd.length > 0) server.cwd = settings.cwd;
  // The consent mode reaches the served profile as the environment variable the
  // profile documents. An explicit `env` entry is the person's own word and
  // wins over the setting, which `warningsFor()` reports when they disagree.
  const env = { ...settings.env };
  if (settings.cuaConsent !== undefined && !Object.hasOwn(env, 'DSH_CUA_CONSENT')) {
    env.DSH_CUA_CONSENT = settings.cuaConsent;
  }
  if (Object.keys(env).length > 0) server.env = env;
  if (settings.serverPath.length > 0) server.path = settings.serverPath;

  const config = {
    port: settings.port,
    host: settings.host,
    outputTransport: 'streamableHttp',
    stateful: settings.stateful,
    sessionTimeout: settings.sessionTimeout,
    healthEndpoint: settings.healthEndpoint,
    mcpServers: { [settings.serverName]: server },
  };
  if (apiKeyFile !== undefined) config.apiKeyFile = apiKeyFile;

  return { config, logLevel: settings.logLevel };
}

/**
 * Render one logger argument as text.
 * @param {unknown} value - one argument.
 * @returns {string} its printable form.
 */
function printable(value) {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.stack ?? value.message;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Parse one server-sent event frame for a JSON-RPC message with `id`.
 * @param {string} frame - one raw SSE frame.
 * @param {number} id - the request id to match.
 * @returns {Record<string, unknown>|undefined} the message, when present.
 */
function messageFromFrame(frame, id) {
  const payload = frame
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trimStart())
    .join('\n');
  if (payload.length === 0) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return undefined;
  }
  return matchMessage(parsed, id);
}

/**
 * Pick the JSON-RPC message with `id` out of a parsed body.
 * @param {unknown} parsed - a message or a batch.
 * @param {number} id - the request id to match.
 * @returns {Record<string, unknown>|undefined} the message, when present.
 */
function matchMessage(parsed, id) {
  const list = Array.isArray(parsed) ? parsed : [parsed];
  for (const entry of list) {
    if (entry !== null && typeof entry === 'object' && entry.id === id) return entry;
  }
  return undefined;
}

/**
 * Read the JSON-RPC answer with `id` from a Streamable HTTP response.
 *
 * A Streamable HTTP server may answer with plain JSON or with a one-message
 * event stream, and the stream may also carry notifications before the answer,
 * so both shapes are read here.
 * @param {Response} response - the HTTP response.
 * @param {number} id - the request id to match.
 * @returns {Promise<Record<string, unknown>>} the message.
 */
async function readRpcAnswer(response, id) {
  const type = String(response.headers.get('content-type') ?? '').toLowerCase();
  if (!type.includes('text/event-stream')) {
    const text = await response.text();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new GatewayError('probe-failed', `the endpoint answered with something that is not JSON (${response.status})`);
    }
    const message = matchMessage(parsed, id);
    if (message === undefined) throw new GatewayError('probe-failed', 'the endpoint answered without the expected JSON-RPC response');
    return message;
  }

  const reader = response.body?.getReader();
  if (reader === undefined) throw new GatewayError('probe-failed', 'the endpoint opened an event stream with no body');
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const message = messageFromFrame(buffer.slice(0, boundary), id);
        buffer = buffer.slice(boundary + 2);
        if (message !== undefined) return message;
        boundary = buffer.indexOf('\n\n');
      }
    }
    const tail = messageFromFrame(buffer, id);
    if (tail !== undefined) return tail;
  } finally {
    await reader.cancel().catch(() => {});
  }
  throw new GatewayError('probe-failed', 'the event stream ended before the JSON-RPC response arrived');
}

/**
 * Create the supervisor.
 * @param {{ logger?: (level: string, message: string) => void }} [options] - Host diagnostics.
 * @returns {object} the supervisor.
 */
export function createGateway({ logger } = {}) {
  /** @type {'stopped'|'starting'|'running'|'stopping'|'error'} */
  let state = 'stopped';
  /** The live `Supergateway` handle, if any. */
  let handle = null;
  /** The settings the live handle was started with. */
  let applied = null;
  /** Failure of the last start, kept until a stop or a good start clears it. */
  let failure = null;
  /** Epoch milliseconds of the current run's start. */
  let startedAt = null;
  /** Whether a deliberate stop is in progress, so an exit is not reported as a crash. */
  let stopping = false;
  /** Whether the listener has died on its own since it was started. */
  let crashed = false;
  /** Whether the plugin is unloading, so a start in flight must not leave a listener behind. */
  let disposed = false;
  /** Bounded log ring; oldest first. */
  const logs = [];
  /** Serializes lifecycle calls so the panel and the model cannot interleave a start with a stop. */
  let queue = Promise.resolve();

  /**
   * Serialize one lifecycle operation.
   * @param {() => Promise<unknown>} operation - the work.
   * @returns {Promise<unknown>} its result.
   */
  const serialize = (operation) => {
    const run = queue.then(operation, operation);
    // The queue must survive a rejection, so it tracks settlement, not success.
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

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
      /* diagnostics must never break the gateway */
    }
  };

  /**
   * Append one line to the ring buffer.
   * @param {'info'|'error'} level - the line's level.
   * @param {string} text - the line.
   * @param {number} limit - how many lines to keep.
   * @returns {void}
   */
  const record = (level, text, limit) => {
    const line = text.length > MAX_LOG_TEXT ? `${text.slice(0, MAX_LOG_TEXT)}…` : text;
    logs.push({ at: Date.now(), level, text: line });
    while (logs.length > limit) logs.shift();
  };

  /**
   * A dialable host for a URL, from a bind address.
   *
   * A wildcard bind is written `127.0.0.1`: a URL naming `0.0.0.0` is one nobody
   * can open. Every other address is used as given, because a gateway bound to a
   * LAN address is reached *by* that address from another machine.
   * @param {string|undefined} host - the bound host.
   * @returns {string} a dialable host.
   */
  const dialHost = (host) => {
    if (host === undefined || host === '' || host === '0.0.0.0' || host === '::' || host === '[::]') return '127.0.0.1';
    if (host.includes(':') && !host.startsWith('[')) return `[${host}]`;
    return host;
  };

  /**
   * The scheme-and-authority of one URL.
   * @param {string|null} url - the URL.
   * @returns {string|null} its origin, or null.
   */
  const originOf = (url) => {
    if (url === null) return null;
    try {
      const parsed = new URL(url);
      return `${parsed.protocol}//${parsed.host}`;
    } catch {
      return null;
    }
  };

  /**
   * The endpoint URLs of a live gateway, exactly as the library reported them.
   *
   * The reported URL is authoritative: supergateway already turns a wildcard
   * bind into `localhost` and brackets an IPv6 address, and it names the address
   * a client on another machine must use when the gateway listens on one. A URL
   * composed here would be a second guess at the same fact.
   * @returns {{ url: string|null, servers: { name: string, url: string }[] }} the endpoints.
   */
  const endpointsOf = () => {
    if (handle === null) return { url: null, servers: [] };
    const servers = (handle.servers ?? [])
      .filter((server) => typeof server?.url === 'string' && server.url.length > 0)
      .map((server) => ({ name: String(server.name ?? ''), url: server.url }));
    const first = servers[0];
    if (first !== undefined) return { url: first.url, servers };
    // No URL reported: a gateway with nothing listening, or a build that does
    // not report one. Compose the address it did report, or admit there is none.
    if (handle.port === undefined) return { url: null, servers: [] };
    const path = applied !== null && applied.serverPath.length > 0 ? `/${applied.serverPath}/mcp` : '/mcp';
    return { url: `http://${dialHost(handle.host)}:${handle.port}${path}`, servers: [] };
  };

  /**
   * The gateway's part of the state envelope.
   * @returns {object} a JSON-safe snapshot.
   */
  const snapshot = () => {
    const { url, servers } = endpointsOf();
    const port = handle?.port ?? null;
    const host = handle?.host ?? applied?.host ?? null;
    const origin = originOf(url);
    return {
      state,
      host,
      port,
      url,
      healthUrl: origin === null || applied === null ? null : `${origin}${applied.healthEndpoint}`,
      serverPath: applied?.serverPath ?? '',
      startedAt,
      uptimeMs: startedAt === null ? null : Date.now() - startedAt,
      error: failure,
      warnings: [],
      servers,
      supergateway: cachedLibrary === undefined ? null : { version: cachedLibrary.version, source: cachedLibrary.source },
    };
  };

  /**
   * Start the gateway.
   * @param {object} settings - normalized settings.
   * @param {{ apiKeyFile?: string, logLimit?: number }} [options] - key file and ring size.
   * @returns {Promise<object>} the new snapshot.
   * @throws {GatewayError} when the gateway refuses to start.
   */
  const start = (settings, { apiKeyFile, logLimit = settings.logLimit } = {}) => serialize(async () => {
    if (disposed) {
      throw new GatewayError('gateway-error', 'the plugin is unloading, so no gateway can be started');
    }
    if (state === 'running' || state === 'starting') {
      throw new GatewayError('already-running', `the gateway is already ${state}`);
    }
    state = 'starting';
    failure = null;
    crashed = false;
    stopping = false;
    record('info', `starting ${settings.command} ${settings.args.join(' ')} on ${settings.host}:${settings.port}`, logLimit);
    try {
      const library = await resolveSupergateway();
      const flags = gatewayFlags(settings, apiKeyFile);
      const started = await library.startSupergateway(flags, {
        logger: {
          info: (...args) => {
            const text = args.map(printable).join(' ');
            record('info', text, logLimit);
            report('info', text);
          },
          error: (...args) => {
            const text = args.map(printable).join(' ');
            record('error', text, logLimit);
            report('error', text);
          },
        },
        onProcessExit: ({ server, code, signal }) => {
          // The stdio server is allowed to exit between sessions: the next
          // client gets a fresh one. Only the line belongs in the panel.
          record('error', `the ${server} process exited (code=${code}, signal=${signal})`, logLimit);
        },
        onHealthChange: ({ server, healthy, error }) => {
          if (healthy) record('info', `${server} answered its health check`, logLimit);
          else record('error', `${server} failed its health check${error === undefined ? '' : `: ${error}`}`, logLimit);
        },
      });
      handle = started;
      applied = { ...settings };
      // The plugin may have unloaded while this start was awaiting the library:
      // a listener nobody can reach from the panel must not survive it.
      if (disposed) {
        await started.close().catch(() => {});
        handle = null;
        applied = null;
        state = 'stopped';
        throw new GatewayError('gateway-error', 'the plugin unloaded while the gateway was starting');
      }
      startedAt = Date.now();
      state = 'running';
      // `closed` settles however the gateway stops. A deliberate stop already
      // moved the state, so only an unexpected first settlement is a crash.
      void started.closed.then(
        () => {
          if (stopping || crashed) return;
          crashed = true;
          handle = null;
          state = 'error';
          startedAt = null;
          failure = { code: 'gateway-closed', message: 'the gateway stopped on its own' };
          record('error', 'the gateway stopped on its own', logLimit);
        },
        (error) => {
          if (stopping || crashed) return;
          crashed = true;
          handle = null;
          state = 'error';
          startedAt = null;
          failure = { code: 'gateway-error', message: error instanceof Error ? error.message : String(error) };
          record('error', `the gateway failed: ${failure.message}`, logLimit);
        },
      );
      const bound = snapshot();
      record('info', `listening on ${bound.url ?? `${settings.host}:${settings.port}`}`, logLimit);
      return bound;
    } catch (error) {
      state = 'error';
      handle = null;
      startedAt = null;
      failure = toFailure(error);
      record('error', failure.message, logLimit);
      throw error instanceof GatewayError
        ? error
        : new GatewayError(failure.code, failure.message, undefined, error instanceof Error ? error : undefined);
    }
  });

  /**
   * Stop the gateway.
   * @param {{ logLimit?: number }} [options] - ring size.
   * @returns {Promise<object>} the new snapshot.
   */
  const stop = ({ logLimit = applied?.logLimit ?? 200 } = {}) => serialize(async () => {
    const current = handle;
    if (current === null) {
      // Nothing is listening: clear an error so the panel returns to idle.
      state = 'stopped';
      failure = null;
      startedAt = null;
      return snapshot();
    }
    stopping = true;
    state = 'stopping';
    try {
      await current.close();
      record('info', 'the gateway stopped', logLimit);
    } catch (error) {
      record('error', `stopping failed: ${error instanceof Error ? error.message : String(error)}`, logLimit);
    } finally {
      handle = null;
      startedAt = null;
      failure = null;
      state = 'stopped';
      stopping = false;
    }
    return snapshot();
  });

  /**
   * Restart with these settings, ending the old listener first.
   * @param {object} settings - normalized settings.
   * @param {{ apiKeyFile?: string, logLimit?: number }} [options] - key file and ring size.
   * @returns {Promise<object>} the new snapshot.
   */
  const restart = async (settings, options) => {
    await stop({ logLimit: options?.logLimit });
    return start(settings, options);
  };

  /**
   * Prove the endpoint really speaks MCP.
   *
   * It performs the same three calls a client makes — `initialize`,
   * `notifications/initialized`, `tools/list` — over HTTP, so a green result
   * means a remote client can work, not merely that a port is open.
   *
   * @param {{ apiKey?: string }} [options] - key to authenticate with.
   * @returns {Promise<object>} `{ ok, latencyMs, tools, protocolVersion?, error? }`.
   */
  const probe = async ({ apiKey } = {}) => {
    const { url } = endpointsOf();
    if (url === null || state !== 'running') {
      return { ok: false, latencyMs: null, tools: [], error: 'the gateway is not running' };
    }
    const startedProbe = Date.now();
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    if (apiKey !== undefined && apiKey.length > 0) headers.authorization = `Bearer ${apiKey}`;
    const signal = AbortSignal.timeout(PROBE_TIMEOUT_MS);
    let sessionId;
    try {
      const initResponse = await fetch(url, {
        method: 'POST',
        headers,
        signal,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: PROBE_PROTOCOL,
            capabilities: {},
            clientInfo: { name: 'dsh-remote-cua', version: '1.0.0' },
          },
        }),
      });
      if (initResponse.status === 401 || initResponse.status === 403) {
        return { ok: false, latencyMs: Date.now() - startedProbe, tools: [], error: `the endpoint refused the request (${initResponse.status}); check the API key` };
      }
      if (!initResponse.ok) {
        return { ok: false, latencyMs: Date.now() - startedProbe, tools: [], error: `the endpoint answered ${initResponse.status}` };
      }
      sessionId = initResponse.headers.get('mcp-session-id') ?? undefined;
      const initialized = await readRpcAnswer(initResponse, 1);
      if (initialized.error !== undefined) {
        return { ok: false, latencyMs: Date.now() - startedProbe, tools: [], error: describeRpcError(initialized.error) };
      }
      const protocolVersion = initialized.result?.protocolVersion;

      const sessionHeaders = sessionId === undefined ? headers : { ...headers, 'mcp-session-id': sessionId };
      // Best effort: a server may answer 202 with no body, and a stateless
      // gateway has no session to notify at all.
      await fetch(url, {
        method: 'POST',
        headers: sessionHeaders,
        signal,
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      }).catch(() => {});

      const listResponse = await fetch(url, {
        method: 'POST',
        headers: sessionHeaders,
        signal,
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      if (!listResponse.ok) {
        return { ok: false, latencyMs: Date.now() - startedProbe, tools: [], error: `tools/list answered ${listResponse.status}`, protocolVersion };
      }
      const listed = await readRpcAnswer(listResponse, 2);
      if (listed.error !== undefined) {
        return { ok: false, latencyMs: Date.now() - startedProbe, tools: [], error: describeRpcError(listed.error), protocolVersion };
      }
      const tools = Array.isArray(listed.result?.tools)
        ? listed.result.tools.map((tool) => String(tool?.name ?? '')).filter((name) => name.length > 0)
        : [];
      return { ok: true, latencyMs: Date.now() - startedProbe, tools, protocolVersion };
    } catch (error) {
      return {
        ok: false,
        latencyMs: Date.now() - startedProbe,
        tools: [],
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };

  /**
   * End the gateway without waiting for a caller.
   * @returns {Promise<void>} resolves once stopped.
   */
  const dispose = async () => {
    disposed = true;
    try {
      await stop();
    } catch {
      /* a plugin unload must not throw on a half-closed gateway */
    }
    handle = null;
    applied = null;
  };

  return {
    start,
    stop,
    restart,
    snapshot,
    probe,
    dispose,
    /**
     * The settings the live listener was started with, for restart detection.
     * @returns {object|null} the applied settings.
     */
    appliedSettings: () => (applied === null ? null : { ...applied }),
    /**
     * Replace the ring buffer's size, keeping the newest lines.
     * @param {number} limit - how many lines to keep.
     * @returns {void}
     */
    setLogLimit: (limit) => {
      while (logs.length > limit) logs.shift();
    },
    /**
     * Record a plugin-level line in the same ring.
     * @param {'info'|'error'} level - the line's level.
     * @param {string} text - the line.
     * @param {number} [limit] - ring size.
     * @returns {void}
     */
    record,
    /**
     * The captured lines, oldest first.
     * @returns {{ at: number, level: string, text: string }[]} a copy.
     */
    logs: () => logs.map((line) => ({ ...line })),
    /** Empty the ring buffer. @returns {void} */
    clearLogs: () => {
      logs.length = 0;
    },
  };
}

/**
 * Normalize a thrown value into the envelope's `error` shape.
 * @param {unknown} error - thrown value.
 * @returns {{ code: string, message: string }} the failure.
 */
function toFailure(error) {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof GatewayError) return { code: error.code, message };
  if (/EADDRINUSE|address already in use/iu.test(message)) {
    return { code: 'port-in-use', message: `the port is already in use: ${message}` };
  }
  return { code: 'gateway-error', message };
}

/**
 * Turn a JSON-RPC error object into one sentence.
 * @param {unknown} error - the `error` member of a response.
 * @returns {string} the sentence.
 */
function describeRpcError(error) {
  if (error !== null && typeof error === 'object') {
    const { message, code } = error;
    if (typeof message === 'string') return typeof code === 'number' ? `${message} (${code})` : message;
  }
  return 'the endpoint answered with a JSON-RPC error';
}

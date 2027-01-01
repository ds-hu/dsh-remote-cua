/**
 * The `remote_cua` tool: the model's handle on the same operations the panel
 * offers, calling the same `lib/service.js` methods.
 *
 * The tool is deliberately chatty about state and quiet about output: `status`
 * answers the state envelope without its log ring, and `logs` is the only action
 * that returns lines, always bounded. That keeps a conversation's context from
 * filling with gateway noise.
 *
 * @module @ds-hu/dsh-remote-cua/lib/tool
 */

/** Default number of log lines `logs` returns. */
const DEFAULT_LOG_LINES = 40;

/** Largest number of log lines `logs` returns. */
const MAX_LOG_LINES = 200;

/** The actions this tool accepts. */
const ACTIONS = ['status', 'start', 'stop', 'restart', 'probe', 'logs', 'configure'];

/** Every settings field `configure` accepts. */
const SETTING_FIELDS = [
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
  'logLimit',
  'autostart',
  'allowInsecureRemote',
];

/**
 * Validate the arguments this tool accepts.
 *
 * A hand-built definition is not schema-checked by the registry, so the shape is
 * checked here before any work happens.
 * @param {unknown} args - raw arguments.
 * @returns {Record<string, any>} the narrowed arguments.
 * @throws {Error} when they are not an object with a known action.
 */
export function assertArguments(args) {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    throw new Error('remote_cua expects an object with an "action"');
  }
  if (!ACTIONS.includes(args.action)) {
    throw new Error(`remote_cua "action" must be one of ${ACTIONS.join(', ')}`);
  }
  if (args.action === 'configure') {
    const settings = args.settings;
    if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) {
      throw new Error('remote_cua "configure" needs a "settings" object');
    }
    const unknown = Object.keys(settings).filter((key) => !SETTING_FIELDS.includes(key));
    if (unknown.length > 0) {
      throw new Error(`remote_cua "configure" does not accept ${unknown.join(', ')}; it takes ${SETTING_FIELDS.join(', ')}`);
    }
  }
  return args;
}

/**
 * Project the state envelope into the bounded shape `status` answers with.
 * @param {object} state - the service envelope.
 * @returns {object} the projection.
 */
export function summarize(state) {
  const gateway = state.gateway;
  return {
    state: gateway.state,
    url: gateway.url,
    host: gateway.host,
    port: gateway.port,
    healthUrl: gateway.healthUrl,
    startedAt: gateway.startedAt === null ? null : new Date(gateway.startedAt).toISOString(),
    uptimeMs: gateway.uptimeMs,
    error: gateway.error,
    warnings: gateway.warnings,
    servers: gateway.servers,
    keySet: gateway.keySet,
    keyHint: gateway.keyHint,
    restartRequired: state.restartRequired === true,
    supergateway: gateway.supergateway,
    tools: state.meta?.tools ?? [],
    settings: {
      serverName: state.settings.serverName,
      command: state.settings.command,
      args: state.settings.args,
      host: state.settings.host,
      port: state.settings.port,
      serverPath: state.settings.serverPath,
      stateful: state.settings.stateful,
      sessionTimeout: state.settings.sessionTimeout,
      autostart: state.settings.autostart,
    },
    logLines: Array.isArray(state.logs) ? state.logs.length : 0,
  };
}

/**
 * Turn a service failure into a message the model can act on.
 * @param {unknown} error - thrown value.
 * @returns {Error} an error carrying the machine code in its message.
 */
function asToolError(error) {
  const code = typeof error?.code === 'string' ? error.code : 'gateway-error';
  const message = error instanceof Error ? error.message : String(error);
  const wrapped = new Error(`${code}: ${message}`);
  wrapped.code = code;
  return wrapped;
}

/**
 * Build the tool definition for one service.
 * @param {object} service - the service from `lib/service.js`.
 * @returns {object} a `ToolDefinition`.
 */
export function createRemoteCuaTool(service) {
  return {
    name: 'remote_cua',
    description: [
      'Manage the Streamable HTTP gateway that serves this computer\'s Computer Use MCP server (`cua-mcp`) to remote clients.',
      'The gateway runs inside the Harness Host, so it exists only while the host process does, and it appears in the DeepSeek Harness Web GUI under Plugins on this bundle\'s row.',
      'Actions: `status` reports the gateway state, its endpoint URL, whether an API key is set, and what the last test listed;',
      '`start`, `stop` and `restart` run the endpoint; `probe` performs a real MCP initialize and tools/list against the endpoint and returns the tool names plus the round-trip time;',
      '`logs` returns the most recent gateway lines, newest last; `configure` writes settings, and answers whether a running endpoint needs a restart to serve them.',
      'The default listen address is loopback, where only this machine can reach it. Binding any other address lets other machines drive this desktop, so it is refused until an API key is set, unless `allowInsecureRemote` is turned on deliberately.',
      'Starting a gateway happens once per Host: a second start while one is running fails rather than opening a second port.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ACTIONS,
          description: 'What to do. `status` is the default to reach for before changing anything.',
        },
        settings: {
          type: 'object',
          description: 'For `configure` only: the settings to change. Omitted fields keep their current value.',
          properties: {
            serverName: { type: 'string', description: 'MCP server name, which is also the endpoint URL\'s first path segment.' },
            command: { type: 'string', description: 'The stdio program to run, for example the dsh launcher or node.' },
            args: { type: 'array', items: { type: 'string' }, description: 'Arguments for `command`, one array entry per argument.' },
            cwd: { type: 'string', description: 'Absolute working directory for the stdio program; an empty string inherits this Host\'s.' },
            env: { type: 'object', description: 'Extra environment for the stdio program. An empty string removes a name.', additionalProperties: { type: 'string' } },
            host: { type: 'string', description: 'Bind address. `127.0.0.1` keeps the endpoint on this machine.' },
            port: { type: 'number', description: 'Listen port, 1 to 65535; 0 asks the operating system for a free one.' },
            serverPath: { type: 'string', description: 'URL path segment for the server; an empty string lets the gateway choose.' },
            stateful: { type: 'boolean', description: 'Keep one stdio process per session. Computer Use programs lose their variables without it.' },
            sessionTimeout: { type: 'number', description: 'Idle milliseconds before a session\'s process is released.' },
            healthEndpoint: { type: 'string', description: 'Path answering the gateway\'s health check.' },
            logLevel: { type: 'string', enum: ['debug', 'info', 'none'], description: 'How much the gateway logs.' },
            logLimit: { type: 'number', description: 'How many log lines to keep, 1 to 2000.' },
            autostart: { type: 'boolean', description: 'Start the gateway whenever this plugin loads.' },
            allowInsecureRemote: { type: 'boolean', description: 'Permit a non-loopback bind with no API key. Only on a network you control.' },
          },
        },
        lines: {
          type: 'number',
          description: `For \`logs\` only: how many of the newest lines to return, ${DEFAULT_LOG_LINES} by default and at most ${MAX_LOG_LINES}.`,
        },
      },
      required: ['action'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      /**
       * Project the canonical value into model-facing text.
       * @param {unknown} _args - validated arguments (unused).
       * @param {unknown} value - canonical result.
       * @returns {{ type: 'text', text: string }[]} one text block of pretty JSON.
       */
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
      },
    },
    /**
     * Run one action.
     * @param {unknown} rawArgs - model arguments.
     * @returns {Promise<Record<string, unknown>>} the canonical result.
     */
    async execute(rawArgs) {
      let args;
      try {
        args = assertArguments(rawArgs);
      } catch (error) {
        throw asToolError(error);
      }
      try {
        switch (args.action) {
          case 'status':
            return summarize(await service.state());
          case 'start':
            return summarize(await service.start());
          case 'stop':
            return summarize(await service.stop());
          case 'restart':
            return summarize(await service.restart());
          case 'probe': {
            const outcome = await service.probe();
            return { probe: outcome.probe, state: summarize(outcome.state) };
          }
          case 'logs': {
            const wanted = numberOr(args.lines, DEFAULT_LOG_LINES);
            const lineCount = Math.min(Math.max(1, Math.trunc(wanted)), MAX_LOG_LINES);
            const lines = service.logs();
            return {
              total: lines.length,
              returned: Math.min(lineCount, lines.length),
              lines: lines.slice(-lineCount).map((line) => ({
                at: new Date(line.at).toISOString(),
                level: line.level,
                text: line.text,
              })),
            };
          }
          case 'configure': {
            const outcome = await service.updateSettings(args.settings);
            return {
              restartRequired: outcome.restartRequired,
              settings: outcome.settings,
              state: summarize(outcome.state),
            };
          }
          default:
            throw new Error(`remote_cua does not know the action ${String(args.action)}`);
        }
      } catch (error) {
        throw asToolError(error);
      }
    },
  };
}

/**
 * Coerce an optional number.
 * @param {unknown} value - candidate.
 * @param {number} fallback - used when the value is not a finite number.
 * @returns {number} the number.
 */
function numberOr(value, fallback) {
  const number = typeof value === 'string' ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) ? number : fallback;
}

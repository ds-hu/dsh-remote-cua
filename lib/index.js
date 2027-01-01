/**
 * `dsh-remote-cua` — the Host half.
 *
 * Assembles the pieces and owns their lifetime: one supervised `supergateway`
 * listener, the management route on the Host web server, and the `remote_cua`
 * tool. Everything the panel and the model can do is implemented once, in
 * `lib/service.js`.
 *
 * The endpoint lives in this process. Unloading the bundle — or stopping it from
 * its page — closes the listener and every stdio child with it, so a remote
 * client can never outlive the person who opened it.
 *
 * @module @ds-hu/dsh-remote-cua
 */
import { API_PREFIX, createApi } from './api.js';
import { createGateway } from './gateway.js';
import { createRemoteCuaTool } from './tool.js';
import { createService, hydrateService } from './service.js';
import { defaultSettings, loadSettings, resolveDataDir } from './settings.js';

/** Plugin name registered with the Loader; must equal the row `id` in the bundle patch. */
export const name = 'dsh-remote-cua';

/**
 * Services this plugin cannot work without. `tools` is optional and requested
 * separately, so the management page keeps working in a profile that composes no
 * tool registry.
 */
export const inject = ['webServer'];

/**
 * Mount the plugin.
 * @param {any} ctx - Host plugin context (Cordis).
 * @returns {Promise<() => Promise<void>>} disposer closing the gateway and the route.
 */
export async function apply(ctx) {
  /**
   * Route diagnostics through the Host logger when present.
   * @param {string} level - `debug` | `info` | `warn` | `error`.
   * @param {string} message - text to record.
   * @returns {void}
   */
  const logger = (level, message) => {
    try {
      const sink = ctx.logger;
      if (sink !== undefined && typeof sink[level] === 'function') {
        sink[level](message);
        return;
      }
      if (typeof sink === 'function') {
        sink(level, message);
        return;
      }
      if (level === 'warn' || level === 'error') console.warn(message);
    } catch {
      /* diagnostics must never break the plugin */
    }
  };

  const dir = resolveDataDir();
  const { settings } = await loadSettings(dir, { defaults: defaultSettings() });
  const gateway = createGateway({ logger });
  const service = await hydrateService(createService({ settings, gateway, logger, dir }), { env: process.env });
  const api = createApi({ service, logger });

  // The route states its own auth rule rather than inheriting the default, so a
  // future default change can neither expose the management surface nor lock the
  // page out of it. The panel fetches it same-origin with the browser's cookie.
  const unregister = ctx.effect(
    () => ctx.webServer.register({
      kind: 'prefix',
      path: API_PREFIX,
      auth: 'required',
      handler: api.handler,
    }),
    'remote-cua: management route',
  );

  // The tool is optional: a profile that composes no tool registry keeps the
  // page, and a preset that omits `tools` stays unaffected.
  ctx.inject(['tools'], (scope) => {
    scope.effect(() => scope.tools.register(createRemoteCuaTool(service)), 'remote-cua: remote_cua tool');
  });

  const current = service.settings();
  logger('info', `remote-cua: settings in ${dir}; ${current.host}:${current.port}${current.autostart ? ', autostart on' : ''}`);

  if (current.autostart === true) {
    // Deliberately not awaited: a start can take seconds, and the profile must
    // finish composing. A failure is reported in the panel, where it belongs.
    void service.start().catch((error) => {
      logger('warn', `remote-cua: autostart failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  return async () => {
    try {
      unregister();
    } catch (error) {
      logger('warn', `remote-cua: route removal failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    await gateway.dispose();
  };
}

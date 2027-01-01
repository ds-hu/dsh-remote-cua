/**
 * The management API's HTTP surface.
 *
 * One prefix route on the Host web server serves every read and mutation the
 * page needs; the page polls `GET /state` and never opens a second channel.
 * Mutations are same-origin JSON and answer with the fresh state, so the page
 * needs no follow-up round trip.
 *
 * This module holds no rule the model-facing tool lacks: both adapters call
 * `lib/service.js`. What lives here is transport only — parsing, the
 * cross-origin fence, status codes, and the error envelope.
 *
 * @module @ds-hu/dsh-remote-cua/lib/api
 */
import {
  asHttpError,
  assertSameOrigin,
  HttpError,
  readJson,
  sendError,
  sendJson,
} from './http.js';

/** Prefix every management route lives under. */
export const API_PREFIX = '/remote-cua/api';

/**
 * Create the request handler.
 * @param {{ service: object, logger?: (level: string, message: string) => void }} options - the service and diagnostics.
 * @returns {{ handler: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void> }} the route.
 */
export function createApi({ service, logger }) {
  /**
   * Answer one request, converting every failure into the envelope the panel reads.
   * @param {import('node:http').IncomingMessage} req - request.
   * @param {import('node:http').ServerResponse} res - response.
   * @returns {Promise<void>} resolves when answered.
   */
  async function handler(req, res) {
    try {
      await route(req, res);
    } catch (error) {
      const httpError = asHttpError(error);
      if (httpError.status >= 500) {
        try {
          logger?.('error', `remote-cua: ${req.method} ${req.url} failed: ${httpError.message}`);
        } catch {
          /* diagnostics must never break the response */
        }
      }
      // A response may already be gone when the client aborted; writing to it
      // then throws, which must not escape as an unhandled rejection.
      try {
        sendError(res, httpError);
      } catch {
        /* the peer is already gone */
      }
    }
  }

  /**
   * Dispatch one request to its operation.
   * @param {import('node:http').IncomingMessage} req - request.
   * @param {import('node:http').ServerResponse} res - response.
   * @returns {Promise<void>} resolves when answered.
   */
  async function route(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname.startsWith(API_PREFIX) ? url.pathname.slice(API_PREFIX.length) || '/' : url.pathname;
    const method = (req.method ?? 'GET').toUpperCase();

    // Every mutation is fenced: the route is same-origin authenticated, so a
    // page on another site must not be able to drive the gateway.
    const mutating = method !== 'GET' && method !== 'HEAD';
    if (mutating) assertSameOrigin(req);

    if (method === 'GET' && path === '/state') {
      sendJson(res, 200, await service.state());
      return;
    }

    if (method === 'GET' && path === '/defaults') {
      sendJson(res, 200, { ok: true, defaults: service.defaults() });
      return;
    }

    if (method === 'GET' && path === '/clients') {
      sendJson(res, 200, { ok: true, ...(await service.clients()) });
      return;
    }

    if (method === 'POST' && path === '/start') {
      sendJson(res, 200, await service.start());
      return;
    }

    if (method === 'POST' && path === '/stop') {
      sendJson(res, 200, await service.stop());
      return;
    }

    if (method === 'POST' && path === '/restart') {
      sendJson(res, 200, await service.restart());
      return;
    }

    if (method === 'POST' && path === '/probe') {
      sendJson(res, 200, { ok: true, ...(await service.probe()) });
      return;
    }

    if (method === 'PUT' && path === '/settings') {
      const patch = await readJson(req);
      const outcome = await service.updateSettings(patch);
      sendJson(res, 200, { ok: true, restartRequired: outcome.restartRequired, settings: outcome.settings, state: outcome.state });
      return;
    }

    if (path === '/key') {
      if (method === 'PUT') {
        // The body is optional: `{ value }` stores a key the person typed, and an
        // absent or empty body asks for a fresh one. That is the shape the page
        // needs, because generating a key has nothing to send.
        const body = await readJson(req);
        const value = body.value;
        if (value !== undefined && typeof value !== 'string') {
          throw new HttpError(400, 'invalid-field', 'value must be a string', { field: 'key' });
        }
        sendJson(res, 200, { ok: true, ...(await service.key.set(value)) });
        return;
      }
      if (method === 'GET') {
        sendJson(res, 200, { ok: true, ...(await service.key.reveal()) });
        return;
      }
      if (method === 'DELETE') {
        sendJson(res, 200, { ok: true, ...(await service.key.clear()) });
        return;
      }
    }

    if (method === 'DELETE' && path === '/logs') {
      service.clearLogs();
      sendJson(res, 200, { ok: true });
      return;
    }

    throw new HttpError(404, 'unknown-route', `no route for ${method} ${path}`);
  }

  return { handler };
}

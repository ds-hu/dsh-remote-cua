/**
 * HTTP helpers for the management API.
 *
 * The route owns its whole response lifecycle (that is the `dsh-host-webserver`
 * contract), so these are plain `node:http` utilities instead of a framework.
 *
 * @module @ds-hu/dsh-remote-cua/lib/http
 */

/** Largest JSON body the management API accepts (bytes). */
export const MAX_JSON_BYTES = 64 * 1024;

/**
 * One request that cannot be answered as asked, carrying its HTTP status.
 *
 * `code` is a stable machine token: the browser half maps it to a localized
 * sentence, so its spelling is part of the plugin's public surface.
 */
export class HttpError extends Error {
  /**
   * @param {number} status - status to send.
   * @param {string} code - stable machine code shown to the panel.
   * @param {string} message - human-readable explanation (English).
   * @param {Record<string, unknown>} [params] - values interpolated by the panel's translation.
   */
  constructor(status, code, message, params) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    if (params !== undefined) this.params = params;
  }
}

/**
 * Write one JSON response.
 * @param {import('node:http').ServerResponse} res - response.
 * @param {number} status - status code.
 * @param {unknown} value - JSON-serializable body.
 * @returns {void}
 */
export function sendJson(res, status, value) {
  const body = `${JSON.stringify(value)}\n`;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}

/**
 * Write one error envelope.
 * @param {import('node:http').ServerResponse} res - response.
 * @param {HttpError} error - error to report.
 * @returns {void}
 */
export function sendError(res, error) {
  const envelope = { ok: false, code: error.code, error: error.message };
  if (error.params !== undefined) envelope.params = error.params;
  sendJson(res, error.status, envelope);
}

/**
 * Read a bounded request body.
 * @param {import('node:http').IncomingMessage} req - request.
 * @param {number} [limit] - byte cap.
 * @returns {Promise<Buffer>} the body.
 */
function readBody(req, limit = MAX_JSON_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      req.destroy?.();
      reject(error);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        fail(new HttpError(413, 'body-too-large', `the request body is larger than ${limit} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (error) => fail(new HttpError(400, 'body-read-failed', error?.message ?? String(error))));
  });
}

/**
 * Read one JSON object body.
 *
 * An empty body is an empty document. A caller that has nothing to send sends
 * nothing — `fetch(url, { method: 'PUT' })` is a legal request, and it carries
 * neither a body nor a media type — so demanding `Content-Type` before looking
 * at the bytes turned "generate a key" into a 415 for every client that omitted
 * the header. The media type is checked once bytes actually arrive, which still
 * refuses a mislabelled payload instead of guessing at it.
 *
 * @param {import('node:http').IncomingMessage} req - request.
 * @returns {Promise<Record<string, unknown>>} parsed object.
 */
export async function readJson(req) {
  const buffer = await readBody(req);
  if (buffer.length === 0) return {};
  const type = String(req.headers['content-type'] ?? '').toLowerCase();
  if (!type.startsWith('application/json')) {
    throw new HttpError(415, 'unsupported-media-type', 'a body needs Content-Type: application/json');
  }
  let parsed;
  try {
    parsed = JSON.parse(buffer.toString('utf8'));
  } catch (error) {
    throw new HttpError(400, 'invalid-json', `the body is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new HttpError(400, 'invalid-body', 'the body must be a JSON object');
  }
  return parsed;
}

/**
 * Browser-trust fence for mutations: no `Origin` (curl, tests, the Host itself)
 * or one whose authority equals the request `Host`.
 *
 * Without it a page on any other site could drive the gateway with the user's
 * cookie, because the route is same-origin authenticated rather than tokenized.
 * @param {import('node:http').IncomingMessage} req - request.
 * @returns {void}
 */
export function assertSameOrigin(req) {
  const origin = req.headers.origin;
  if (origin === undefined) return;
  let authority;
  try {
    authority = new URL(origin).host;
  } catch {
    throw new HttpError(403, 'cross-origin', 'the request Origin is not a valid origin');
  }
  if (req.headers.host === undefined || authority !== req.headers.host) {
    throw new HttpError(403, 'cross-origin', 'the request Origin does not match its Host');
  }
}

/**
 * Normalize a thrown value into an `HttpError`.
 *
 * A `SettingsError` or `GatewayError` carries its own code, which the panel
 * needs; anything else becomes a generic `server-error`.
 * @param {unknown} error - thrown value.
 * @returns {HttpError} reportable error.
 */
export function asHttpError(error) {
  if (error instanceof HttpError) return error;
  const code = typeof error?.code === 'string' ? error.code : 'server-error';
  const message = error instanceof Error ? error.message : String(error);
  const status = STATUS_BY_CODE[code] ?? 500;
  return new HttpError(status, code, message, error?.params);
}

/**
 * HTTP status for the codes the Host modules raise.
 *
 * A settings or gateway problem is the caller's to fix, so it is a 4xx: only an
 * unrecognized failure is a server error.
 */
const STATUS_BY_CODE = {
  'invalid-field': 400,
  'invalid-settings': 400,
  'invalid-body': 400,
  'exposed-without-key': 400,
  'not-running': 409,
  'already-running': 409,
  'port-in-use': 409,
  'supergateway-missing': 503,
  'gateway-error': 502,
  'probe-failed': 502,
  'unknown-route': 404,
};

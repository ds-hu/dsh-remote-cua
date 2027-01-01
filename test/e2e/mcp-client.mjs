/**
 * A minimal MCP **Streamable HTTP** client, written against the protocol rather
 * than against a library.
 *
 * The e2e suite's job is to prove a third-party client can use the endpoint, so
 * it must not reuse the plugin's own probe (a probe that shares the plugin's
 * bugs proves nothing). This client does what the specification requires and
 * nothing more:
 *
 * - `POST` with `Accept: application/json, text/event-stream` and JSON in,
 * - keep the `Mcp-Session-Id` the first answer carries, and send it back,
 * - read the answer as plain JSON *or* as a one-message event stream, because a
 *   Streamable HTTP server may answer either way.
 *
 * @module test/e2e/mcp-client
 */

/**
 * One JSON-RPC failure reported by the server.
 */
export class McpError extends Error {
  /**
   * @param {string} message - what went wrong.
   * @param {Record<string, unknown>} [rpcError] - the server's `error` member.
   */
  constructor(message, rpcError) {
    super(message);
    this.name = 'McpError';
    this.rpcError = rpcError;
  }
}

/**
 * Pull the JSON-RPC message with `id` out of one parsed body or event-stream frame.
 * @param {unknown} parsed - parsed JSON.
 * @param {number} id - the request id.
 * @returns {Record<string, unknown>|undefined} the matching message.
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
 * An event stream is read frame by frame and abandoned as soon as the answer
 * arrives: a server may keep the stream open for further messages, and waiting
 * for the end would hang the suite.
 * @param {Response} response - the HTTP response.
 * @param {number} id - the request id to match.
 * @returns {Promise<Record<string, unknown>>} the answer.
 */
async function readAnswer(response, id) {
  const type = String(response.headers.get('content-type') ?? '').toLowerCase();
  if (!type.includes('text/event-stream')) {
    const text = await response.text();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new McpError(`the endpoint answered ${response.status} with something that is not JSON: ${text.slice(0, 400)}`);
    }
    const message = matchMessage(parsed, id);
    if (message === undefined) throw new McpError(`the endpoint answered without the expected JSON-RPC response: ${text.slice(0, 400)}`);
    return message;
  }

  const reader = response.body?.getReader();
  if (reader === undefined) throw new McpError('the endpoint opened an event stream with no body');
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const payload = frame
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart())
          .join('\n');
        if (payload.length > 0) {
          let parsed;
          try {
            parsed = JSON.parse(payload);
          } catch {
            throw new McpError(`an event-stream frame is not JSON: ${payload.slice(0, 400)}`);
          }
          const message = matchMessage(parsed, id);
          if (message !== undefined) return message;
        }
        boundary = buffer.indexOf('\n\n');
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  throw new McpError('the event stream ended before the JSON-RPC answer arrived');
}

/**
 * A client for one MCP endpoint.
 */
export class McpHttpClient {
  /** @type {number} next request id. */
  #nextId = 1;

  /**
   * @param {{ url: string, token?: string, timeoutMs?: number }} options - endpoint, bearer token, request timeout.
   */
  constructor({ url, token, timeoutMs = 30_000 }) {
    this.url = url;
    this.token = token;
    this.timeoutMs = timeoutMs;
    /** Session id the gateway assigned, once initialized. */
    this.sessionId = undefined;
    /** Protocol revision negotiated by `initialize`. */
    this.protocolVersion = undefined;
  }

  /**
   * The headers every request carries.
   * @param {boolean} [withSession] - include the session header once there is one.
   * @returns {Record<string, string>} the headers.
   */
  headers(withSession = true) {
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    if (this.token !== undefined) headers.authorization = `Bearer ${this.token}`;
    if (withSession && this.sessionId !== undefined) {
      headers['mcp-session-id'] = this.sessionId;
      // A stateless gateway ignores it; a stateful one may demand it matches
      // what `initialize` negotiated.
      if (this.protocolVersion !== undefined) headers['mcp-protocol-version'] = this.protocolVersion;
    }
    return headers;
  }

  /**
   * POST one JSON-RPC message and answer the raw response.
   * @param {Record<string, unknown>} body - the message.
   * @returns {Promise<Response>} the response.
   */
  async post(body) {
    const response = await fetch(this.url, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const session = response.headers.get('mcp-session-id');
    if (session !== null && session.length > 0) this.sessionId = session;
    return response;
  }

  /**
   * Send one request and return its `result`.
   * @param {string} method - the JSON-RPC method.
   * @param {Record<string, unknown>} [params] - its parameters.
   * @returns {Promise<Record<string, any>>} the `result` member.
   */
  async request(method, params) {
    const id = this.#nextId++;
    const response = await this.post({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new McpError(`${method} was refused with HTTP ${response.status}${detail.length > 0 ? `: ${detail.slice(0, 400)}` : ''}`);
    }
    const answer = await readAnswer(response, id);
    if (answer.error !== undefined) {
      throw new McpError(`${method} answered a JSON-RPC error: ${JSON.stringify(answer.error)}`, answer.error);
    }
    return answer.result ?? {};
  }

  /**
   * Perform the opening handshake, including the notification the spec owes the server.
   * @returns {Promise<{ protocolVersion: string, serverInfo: unknown, capabilities: unknown }>} the negotiated facts.
   */
  async initialize() {
    const result = await this.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'dsh-remote-cua-e2e', version: '0.0.0' },
    });
    this.protocolVersion = typeof result.protocolVersion === 'string' ? result.protocolVersion : undefined;
    // A notification takes no answer; the server may answer 202 or 204. Its
    // failure is not fatal here, but it must not be left unread.
    const notified = await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await notified.text().catch(() => '');
    return result;
  }

  /**
   * List the tools the endpoint serves.
   * @returns {Promise<{ name: string, description?: string }[]>} the tools.
   */
  async listTools() {
    const result = await this.request('tools/list', {});
    return Array.isArray(result.tools) ? result.tools : [];
  }

  /**
   * Call one tool.
   * @param {string} name - the tool name.
   * @param {Record<string, unknown>} [args] - its arguments.
   * @returns {Promise<{ text: string, isError: boolean }>} the first text block.
   */
  async callTool(name, args = {}) {
    const result = await this.request('tools/call', { name, arguments: args });
    const blocks = Array.isArray(result.content) ? result.content : [];
    const text = blocks
      .filter((block) => block !== null && typeof block === 'object' && block.type === 'text')
      .map((block) => String(block.text ?? ''))
      .join('\n');
    return { text, isError: result.isError === true };
  }
}

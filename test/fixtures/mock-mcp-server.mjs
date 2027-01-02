#!/usr/bin/env node
/**
 * A dependency-free stdio MCP server for the end-to-end suite.
 *
 * CI has no Computer Use provider, so the real `dsh --profile cua-mcp` command
 * cannot start there. This fixture stands in for it behind the same gateway:
 * it speaks newline-delimited JSON-RPC on stdin/stdout, exactly like the stdio
 * transport supergateway relays, and it exposes two tools whose behaviour is
 * the test's evidence rather than decoration:
 *
 * - `mock_echo` proves arguments survive the whole HTTP -> gateway -> stdio hop.
 * - `mock_counter` increments a module-level counter, so two calls in one MCP
 *   session that answer 1 then 2 prove that `stateful: true` kept ONE stdio
 *   process alive between requests. A fresh process per request would answer 1
 *   both times, which is the failure the assertion is there to catch.
 * - `mock_env` reports the `DSH_CUA_*` variables the child was started with, so
 *   the e2e suite can prove the gateway passed the configured consent mode on
 *   to the served profile rather than only accepting the setting.
 *
 * Nothing but JSON-RPC lines may reach stdout: a stray `console.log` would be
 * a protocol error, so diagnostics go to stderr, which supergateway captures
 * into the panel's log ring.
 *
 * Spawned by `lib/gateway.js` through supergateway; never imported by a test.
 */

import { createInterface } from 'node:readline';

/** Protocol revision this server claims; supergateway 4.5.0 relays it verbatim. */
const PROTOCOL_VERSION = '2025-06-18';

/** Server identity reported by `initialize`. */
const SERVER_INFO = { name: 'dsh-remote-cua-mock', version: '0.0.0' };

/**
 * Calls answered so far in this process.
 *
 * Its whole point is that it is process-local: the stateful assertion in the
 * e2e suite compares two calls inside one MCP session, so a value above 1 can
 * only come from the same child process.
 */
let counter = 0;

/** The tools the fixture advertises. */
const TOOLS = [
  {
    name: 'mock_echo',
    description: 'Echo the text back. Proves arguments cross the gateway intact.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', description: 'Text to echo back.' } },
      required: ['text'],
    },
  },
  {
    name: 'mock_counter',
    description: 'Return how many times this process has answered, counting from 1.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'mock_env',
    description: 'Report the DSH_CUA_* variables this stdio process was started with.',
    inputSchema: { type: 'object', properties: {} },
  },
];

/**
 * One MCP text result.
 * @param {string} text - the content to answer with.
 * @param {boolean} [isError] - whether the tool call failed.
 * @returns {object} the `tools/call` result.
 */
function textResult(text, isError) {
  return { content: [{ type: 'text', text }], ...(isError === true ? { isError: true } : {}) };
}

/**
 * Run one tool.
 * @param {string} name - the tool name the client asked for.
 * @param {Record<string, unknown>} args - its arguments.
 * @returns {object} a `tools/call` result.
 */
function callTool(name, args) {
  if (name === 'mock_echo') {
    const text = typeof args.text === 'string' ? args.text : '';
    return textResult(text);
  }
  if (name === 'mock_counter') {
    counter += 1;
    return textResult(String(counter));
  }
  if (name === 'mock_env') {
    // Only the two variables the profile documents: this fixture must never
    // become a way to print the rest of the environment into a test log.
    return textResult(JSON.stringify({
      DSH_CUA_CONSENT: process.env.DSH_CUA_CONSENT ?? null,
      DSH_CUA_WORKSPACE: process.env.DSH_CUA_WORKSPACE ?? null,
    }));
  }
  // An unknown tool is a call-level failure, not a protocol failure: the MCP
  // spec answers 200 with isError, which is what a real server does too.
  return textResult(`unknown tool: ${name}`, true);
}

/**
 * Answer one parsed JSON-RPC message.
 *
 * Returns `undefined` for notifications, which take no answer at all: writing
 * one is the classic way a hand-written MCP server breaks real clients.
 * @param {Record<string, unknown>} message - the parsed message.
 * @returns {Record<string, unknown>|undefined} the response, when one is due.
 */
function handle(message) {
  const { id, method, params } = message;
  const isRequest = id !== undefined && id !== null;
  if (method === undefined || !isRequest) return undefined;

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      },
    };
  }

  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };

  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS } };

  if (method === 'tools/call') {
    const call = params ?? {};
    const name = typeof call.name === 'string' ? call.name : '';
    const args = typeof call.arguments === 'object' && call.arguments !== null ? call.arguments : {};
    return { jsonrpc: '2.0', id, result: callTool(name, args) };
  }

  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${String(method)}` },
  };
}

/**
 * Write one response as a single line.
 * @param {Record<string, unknown>} response - the message.
 * @returns {void}
 */
function send(response) {
  // `JSON.stringify` cannot emit a newline inside a JSON string literal, so one
  // write is exactly one protocol line.
  process.stdout.write(`${JSON.stringify(response)}\n`);
}

const lines = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });

lines.on('line', (line) => {
  const trimmed = line.trim();
  if (trimmed.length === 0) return;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch (error) {
    // A parse error is reported on stderr: it has no id to answer, and writing
    // an unaddressed error to stdout would corrupt the stream for the client.
    process.stderr.write(`mock-mcp-server: unparsable line (${error instanceof Error ? error.message : String(error)})\n`);
    return;
  }
  let response;
  try {
    response = handle(message);
  } catch (error) {
    process.stderr.write(`mock-mcp-server: handler failed (${error instanceof Error ? error.stack ?? error.message : String(error)})\n`);
    const id = message?.id ?? null;
    response = { jsonrpc: '2.0', id, error: { code: -32603, message: 'Internal error' } };
  }
  if (response !== undefined) send(response);
});

lines.on('close', () => {
  // stdin EOF is how supergateway ends a stdio server; leaving on the same tick
  // keeps the process from lingering past the transport that closed it.
  process.stderr.write(`mock-mcp-server: stdin closed after ${counter} counter call(s), exiting\n`);
  process.exit(0);
});

process.stderr.write(`mock-mcp-server: ready (${PROTOCOL_VERSION})\n`);

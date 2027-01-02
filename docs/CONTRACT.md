# dsh-remote-cua internal contract

This document is the frozen interface between the modules of `@ds-hu/dsh-remote-cua`.
Every module below may be changed only together with this file.

The plugin has one job: **supervise `supergateway` so that the `cua-mcp` stdio MCP
server is reachable as a Streamable HTTP endpoint, and let a person drive that
from the DeepSeek Harness Web GUI.**

## Package facts

| Item | Value |
| --- | --- |
| package name | `@ds-hu/dsh-remote-cua` |
| Loader row id | `dsh-remote-cua` |
| bundle patch | `cordis.patch.yml` |
| client slot key | `plugins.row.config` with key `@ds-hu/dsh-remote-cua#dsh-remote-cua` |
| client module id | `@ds-hu/dsh-remote-cua` (must equal the package name) |
| panel API prefix | `/remote-cua/api` |
| data directory | `$DSH_HOME/remote-cua/` (`settings.json`, `api-key.txt`) |
| model-facing tool | `remote_cua` |
| gateway library | `supergateway` (`^4.5.0`), imported in-process |

The `cua-mcp` profile is *not* created by this plugin. It is a shipped DSH profile:
`dsh --profile cua-mcp` is an MCP stdio server exposing `cua_get_api_reference`,
`cua_run_code` and `cua_reset`. This plugin only runs that command behind a
gateway.

## Module map (Host half)

```
lib/index.js     plugin entry: assemble modules, register route + tool, autostart
lib/settings.js  defaults, detection, normalization, validation, disk persistence
lib/gateway.js   supergateway resolution, lifecycle, log ring buffer, MCP probe
lib/service.js   the ONE implementation of every operation (UI and tool callers)
lib/api.js       HTTP surface: parse -> service -> serialize. No business rules.
lib/http.js      bounded JSON body read, same-origin fence, error envelopes
lib/tool.js      the `remote_cua` ToolDefinition delegating to lib/service.js
```

`lib/api.js` and `lib/tool.js` are adapters. Neither holds a rule that the other
lacks: both call `lib/service.js`, per the Harness rule "one operation, two callers".

## Settings document

`settings.json` is the runtime-editable state. The Loader row's `config` supplies
bootstrap defaults only; it is never rewritten by the plugin.

```js
{
  version: 1,
  serverName: 'cua-mcp',      // mcpServers key -> also the URL path segment
  command: '<abs node>',      // stdio program; default process.execPath
  args: ['<abs dsh>/lib/bin.js', '--profile', 'cua-mcp'],
  cwd: '',                    // '' = inherit the Host working directory
  env: {},                    // extra env for the stdio server; '' values dropped
  host: '127.0.0.1',
  port: 8787,
  serverPath: 'cua-mcp',      // supergateway server `path`; '' = library default
  stateful: true,
  sessionTimeout: 600000,
  healthEndpoint: '/healthz',
  logLevel: 'info',           // 'debug' | 'info' | 'none'
  logLimit: 200,
  cuaConsent: 'allow',        // 'allow' | 'elicit', sent to the child as DSH_CUA_CONSENT
  autostart: false,
  allowInsecureRemote: false
}
```

Rules:

- `host` other than a loopback literal (`127.0.0.0/8`, `::1`, `localhost`) together
  with no API key is **refused at start** unless `allowInsecureRemote` is true.
  The refusal code is `exposed-without-key` and the message names both escapes.
- The same refusal applies to `PUT /settings`: binding a reachable address is
  refused unless a key is stored or `allowInsecureRemote` is true. The key state
  is the one stored in the data directory, not a value in the patch, so the
  order that works is *store the key, then bind the address* — and a remote bind
  that was saved earlier is refused at start after the key is deleted.
- `env` keys must match `/^[^=\0]+$/u`, values must not contain NUL.
- `port` is an integer `1..65535` (0 allowed = pick a free port).
- `sessionTimeout` is an integer `1000..86400000` (supergateway rejects `0`, so the floor is one second).
- `logLimit` is an integer `1..2000`.
- `cuaConsent` is `'allow'` or `'elicit'`. It is passed to the stdio server as
  `DSH_CUA_CONSENT`, which the served `cua-mcp` profile reads for application and
  system-input approval: `allow` approves them for the connection, `elicit` sends
  a form request to the MCP client and refuses when the client cannot display
  one. It defaults to `allow` because the remote clients this gateway exists for
  initialize with no form-elicitation capability — DeepSeek Harness's own MCP
  client among them — and an endpoint whose every useful call is refused is not
  a working endpoint. Access control is the bind address and the API key.
- `env.DSH_CUA_CONSENT`, when present, overrides `cuaConsent` for the served
  process (the explicit entry is the operator's own word); `warningsFor()` reports
  the disagreement with `consent-overridden`.
- Unknown keys are dropped, never stored.

## Gateway states

`stopped -> starting -> running -> stopping -> stopped`, and `error` from any of
`starting` / `running` when the gateway dies or refuses to start. `error` keeps the
message until the next successful start or an explicit reset by `stop`.

## `GET /remote-cua/api/state` (and the tool's `status` action)

```js
{
  ok: true,
  gateway: {
    state: 'running',
    host: '127.0.0.1',
    port: 8787,                    // the bound port (resolved when 0 was asked)
    url: 'http://127.0.0.1:8787/cua-mcp/mcp',   // reported by supergateway, never guessed
    healthUrl: 'http://127.0.0.1:8787/healthz',
    serverPath: 'cua-mcp',
    startedAt: 1700000000000,      // ms epoch, null when stopped
    uptimeMs: 12345,               // null when stopped
    error: null,                   // { code, message } when state === 'error'
    warnings: [{ code, message }], // non-fatal advisories
    servers: [{ name, url }],      // from gateway.servers
    keySet: true,
    keyHint: '…f3a1',              // last 4 characters, null when unset
    supergateway: { version: '4.5.0', source: 'module' }
  },
  settings: { /* whole settings document */ },
  meta: {
    dshVersion: '0.4.0-rc.1',
    node: 'v22.22.1',
    platform: 'linux',
    dshHome: '/home/me/.dsh',
    dataDir: '/home/me/.dsh/remote-cua',
    defaults: { /* defaultSettings() */ },
    tools: ['cua_get_api_reference', 'cua_run_code', 'cua_reset']  // last probe, [] before one
  },
  logs: [{ at: 1700000000000, level: 'info' | 'error', text: '...' }]   // oldest first
}
```

## Routes

| Method | Path | Body | Answer |
| --- | --- | --- | --- |
| GET | `/state` | – | state envelope above |
| POST | `/start` | – | state envelope |
| POST | `/stop` | – | state envelope |
| POST | `/restart` | – | state envelope |
| POST | `/probe` | – | `{ ok, probe: { ok, latencyMs, tools, protocolVersion?, checkedAt, error? }, state }` |
| PUT | `/settings` | partial settings | `{ ok, restartRequired, state }` |
| GET | `/defaults` | – | `{ ok, defaults }` |
| PUT | `/key` | `{ value? }` | `{ ok, keySet, keyHint, value? }` (no value: a fresh key) |
| GET | `/key` | – | `{ ok, keySet, keyHint, value? }` — explicit reveal, so `value` is present only for a stored key |
| DELETE | `/key` | – | `{ ok, keySet: false }` |
| GET | `/clients` | – | `{ ok, clients: [{ id, label, language, config }] }` |
| DELETE | `/logs` | – | `{ ok }` |

An **empty body is an empty document**. A write that has nothing to send may
send nothing, in which case the body reads as `{}` — that is how a browser
encodes `fetch(url, { method: 'PUT' })`, and it is what "generate a key" relies
on. A request that does carry bytes must declare `Content-Type:
application/json` (otherwise `415 unsupported-media-type`) and they must parse
to an object (`400 invalid-json` / `400 invalid-body`). The page sends `{}`
explicitly rather than relying on this, so either side can be corrected alone.

`warnings` is non-fatal advice, and it mixes two sources: the settings as
configured (present whether or not the gateway runs, from `warningsFor()`) and
the listener (only while `state === 'running'`). `snapshot.warnings` is a
forward-compatible slot the supervisor may fill; the code below is appended by
the service.

| code | when |
| --- | --- |
| `unexpected-command` | `args` do not name `--profile cua-mcp`, so the endpoint will serve whatever the command starts |
| `short-session-timeout` | `sessionTimeout < 60000`: the Computer Use process is recycled between client turns |
| `stateless-sessions` | `stateful !== true`: `cua_run_code` loses its variables between calls |
| `verbose-logs` | `logLevel === 'debug'`: every JSON-RPC message is recorded, program output included |
| `consent-needs-forms` | `cuaConsent === 'elicit'`: the client is asked to display an approval form, so clients that cannot (DeepSeek Harness's own MCP client included) have every application and system-input request refused |
| `consent-overridden` | `env.DSH_CUA_CONSENT` exists and disagrees with `cuaConsent`: the explicit environment entry wins |
| `port-reassigned` | while running: the listener bound a port other than the one it was asked for, so `port` reports what is bound. A save that only needs a restart is **not** this; it is `restartRequired` |

Every failure answers `{ ok: false, code, error }` with a 4xx/5xx status.
`code` is a stable machine token (`invalid-field`, `exposed-without-key`,
`supergateway-missing`, `port-in-use`, `already-running`, `not-running`,
`probe-failed`, `gateway-error`, `body-too-large`, `cross-origin`, ...).

`restartRequired` in `PUT /settings` is true when the running gateway needs a
restart to serve the new settings; the plugin does **not** restart it implicitly,
so a person keeps control of a live endpoint. The panel offers the restart.

`GET /clients` answers ready-to-paste configurations that carry the current API
key: `{ mcpServers: { cua-mcp: { type: 'streamableHttp', url, headers } } }`
(`language: 'json'`), one entry for each of `claude-code`, `codex` (`language:
'toml'`) and `generic`.

## `remote_cua` tool

`parameters.action` is one of `status`, `start`, `stop`, `restart`, `probe`,
`logs`, `configure`. `configure` takes the same partial settings object as
`PUT /settings`. The tool answers the same JSON values the routes answer, minus
secrets: no action ever returns the API key.

## Client half

`lib/client.js` is a module-loader bundle (no import/export, `require('react')`
only) that:

1. registers its dictionaries with `ctx.locale.register('remoteCua', { zh, en })`,
2. mounts one `<style>` tag it also removes on dispose (`lib/client.css` mirrors it),
3. registers the management page on `plugins.row.config` under the key above,
4. polls `GET /remote-cua/api/state` every 4 s while the page is mounted, with an
   `AbortController` it aborts on unmount, and aborts every request on dispose.

The page renders the management console from the owner props `{ view, form }`:
a status card with the lifecycle actions and the endpoint, the warnings, the
client snippets, the settings form, the probe result and the log list.

`view: 'summary'` is deliberately **not** implemented. The host renders it only
where a row has no description (`description ?? renderSlot(...)` in the installed
plugin manager), and a bundle must carry a locale `meta.description` for the
Plugins list, so on DSH 0.4.0-rc.1 that branch is unreachable: promising a
one-line row summary would promise an interface the host cannot show. The status
card answers "is it up?" instead.

Two behaviours the page owes the person, because a save is not self-evident:

- a settings outcome is reported **inside the settings card**, next to the
  control that produced it, and never only in a page-level banner above every
  card;
- a client snippet is offered only while the gateway runs, and is discarded when
  the endpoint URL, the key or the settings that shape the URL change, so a
  copied configuration always names the endpoint that is live.

Styling uses only `--dsw-alias-*` tokens; visible text goes through the locale
service. No Harness Client package is imported.

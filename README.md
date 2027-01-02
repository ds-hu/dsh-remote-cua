# Remote Computer Use gateway for DeepSeek Harness

**远程计算机使用网关 — serve the `cua-mcp` Computer Use MCP server over Streamable HTTP, started and watched from DSH's Plugins page.**

DeepSeek Harness ships the **`cua-mcp`** profile. `dsh --profile cua-mcp` is an MCP **stdio**
server for Computer Use: it offers `cua_get_api_reference`, `cua_run_code` and `cua_reset`, and
drives the applications and windows of the machine it runs on. A stdio server has to be launched by
the client on that same machine — which rules out a client on another computer, in a container, or
on a phone.

This bundle closes that gap inside the Harness Host. It runs
[`supergateway`](https://github.com/supercorp-ai/supergateway) in the Host process to put that stdio
server behind a **Streamable HTTP** endpoint, and gives you one page — **Plugins** → the bundle's
row → **Configure Remote Computer Use gateway** — where you start and stop it, read the endpoint,
copy ready-to-paste client configuration, test it and read its log.

Nothing is proxied anywhere else: the only traffic is what your clients send to the endpoint you
configure, on the address you configure.

## What it does

- **Runs the gateway in-process.** `supergateway` is imported as a library — not its CLI, and no
  extra install step. It spawns the configured stdio command (by default this installation's `dsh`
  with `--profile cua-mcp`) and serves it at `http://<host>:<port>/<serverPath>/mcp`.
- **A management page on the bundle's own row.** Start, stop and restart the gateway, watch the
  `stopped → starting → running → stopping → stopped` state (or `error`), see the bound address and
  the exact endpoint URL, and read non-fatal warnings.
- **Ready-to-paste client configuration** for Claude Code, Codex and generic `mcpServers` JSON. The
  snippets carry the current API key and the header this gateway expects, so you copy rather than
  retype.
- **A real connection test.** Test endpoint runs one MCP initialize handshake against the running
  gateway and lists the tools it answers with, plus the round-trip latency.
- **A bounded log** of gateway output, kept to `logLimit` lines and clearable from the page,
  instead of a terminal you have to keep open.
- **One settings document** in `$DSH_HOME/remote-cua/`, saved from the page. Saving never rewrites
  your profile patch.
- **A Host tool for the model.** `remote_cua` exposes the same operations to the agent — `status`,
  `start`, `stop`, `restart`, `probe`, `logs`, `configure` — and never returns the API key.

## What it is not

- It does not make the DSH Web GUI remote, and it is not a remote shell. The endpoint is an MCP
  server that exposes the three `cua-mcp` tools and nothing else.
- It does not create, configure or validate the `cua-mcp` profile. That profile is shipped with
  DSH; this plugin runs `dsh --profile cua-mcp` as a child process and shows you its log.
- It does not add authentication to `cua-mcp` itself. The API key described below guards this
  gateway's endpoint.

## Requirements

- **DSH** `0.4.0-rc.1` or newer in the 0.4 line — `engines.dsh: ^0.4.0-rc.1`. That is the release the
  end-to-end proof runs against; an older 0.3 line is refused at install rather than half-working.
- **Node.js** 20 or newer.
- **A working `cua-mcp` profile on this machine.** Run `dsh --profile cua-mcp` once in a terminal
  and confirm it lists `cua_get_api_reference`, `cua_run_code` and `cua_reset`. The first start
  creates the profile from its template.
- **A CUA provider for this platform** if you want `cua_run_code` to do anything: the shipped macOS
  and native Windows providers. On another Host the profile starts without a provider; the listing
  carries the reference and reset tools, which answer with an error naming the missing provider, and
  `cua_run_code` is `unknown tool`. On macOS, grant Accessibility and Screen Recording to the
  helper before expecting programs to run.

## Install

In the DSH Web GUI (recommended): open **Plugins**, click **Add plugin**, enter
`@ds-hu/dsh-remote-cua`, then **Install** and, when DSH offers it, **Enable now**. The bundle appears
in the plugin list of every profile that loads it.

From a terminal, the same package through the profile's own dependency set:

```sh
dsh plugin --profile <name> add @ds-hu/dsh-remote-cua
```

That command forwards to pnpm in the profile directory, so it installs the package but does not
select the bundle. Finish in **Plugins** (enable the bundle), or add `@ds-hu/dsh-remote-cua` to
`dsh.profile.bundles` in `$DSH_HOME/profiles/<name>/package.json` and reload the profile. A running
`dsh web` picks the bundle up live where HMR is enabled; otherwise restart it.

## First run

1. Enable the bundle in **Plugins**; its row appears in the bundle's card.
2. Open the row's configuration control — **Configure Remote Computer Use gateway**. The management
   page opens.
3. Check the command. The defaults are this installation's `node` executable and
   `<dsh>/lib/bin.js --profile cua-mcp`. Defaults are detected from the running Harness, so a normal
   installation needs no edit; a moved or source-checkout `dsh` needs `command` and `args` fixed.
4. Press **Start**. The state goes `starting` → `running`, and the endpoint appears:
   `http://127.0.0.1:8787/cua-mcp/mcp`.
5. Press **Test endpoint** once. The probe initializes against the endpoint and lists the tools it
   answers with — the three `cua-mcp` tools when the profile is healthy. Copy the endpoint or one of
   the client snippets.

The gateway runs inside the Harness Host, so it keeps serving after this page, or this browser tab,
is closed: the row's status card is a report of that server-side state, not a switch that only works
while the GUI is open.

## Connecting clients

The page hands out three configurations built from the current settings: **Claude Code** (JSON),
**Codex** (TOML) and a generic **`mcpServers`** entry. When an API key is set they carry it as an
`Authorization: Bearer` header — copy them instead of retyping, and after rotating the key copy them
again.

### Claude Code

For a loopback endpoint without a key:

```sh
claude mcp add --transport http cua-mcp http://127.0.0.1:8787/cua-mcp/mcp
```

With a key, add the header as `--header "Authorization: Bearer <key>"`, or paste the page's JSON
entry with `claude mcp add-json cua-mcp '<json entry from the page>'`. That JSON is also the object
a project `.mcp.json` holds under `mcpServers`.

### Codex

Paste the page's TOML entry into `~/.codex/config.toml`:

```toml
[mcp_servers.cua-mcp]
url = "http://127.0.0.1:8787/cua-mcp/mcp"
```

With an API key the page's entry carries one more line in Codex's spelling,
`http_headers = { Authorization = "Bearer <key>" }`; without a key the line is absent. Codex users
who need the server before the first model request can also set `required = true`, as in the
`cua-mcp` documentation.

### Generic

```json
{
  "mcpServers": {
    "cua-mcp": {
      "type": "streamableHttp",
      "url": "http://127.0.0.1:8787/cua-mcp/mcp",
      "headers": { "Authorization": "Bearer <key>" }
    }
  }
}
```

The page fills in the key; without one the `headers` entry is absent.

A client that allows tools by name must allow all three: a model that is denied
`cua_get_api_reference` has no `cua` API reference to write a program against.

## Settings

Everything is edited on the page and stored in `$DSH_HOME/remote-cua/settings.json`. The Loader row
in this bundle's `cordis.patch.yml` deliberately carries no configuration.

| Setting | Default | Meaning |
| --- | --- | --- |
| `serverName` | `cua-mcp` | Name of the proxied server: the `mcpServers` key in the snippets, and the default URL path segment. |
| `command` | this Harness's `node` | Program that runs the stdio MCP server. |
| `args` | `<dsh>/lib/bin.js --profile cua-mcp` | Arguments for that program. |
| `cwd` | empty | Working directory for the stdio server; empty inherits the Host's. |
| `env` | `{}` | Extra environment for the stdio server, for example `DSH_HOME` or `DSH_CUA_WORKSPACE`. Entries with an empty value are dropped. A `DSH_CUA_CONSENT` entry here overrides `cuaConsent`. |
| `host` | `127.0.0.1` | Listen address. Loopback by default. |
| `port` | `8787` | Listen port; `0` picks a free port, and the page reports the port that was bound. |
| `serverPath` | `cua-mcp` | Path segment the gateway serves under; empty uses the library default. |
| `stateful` | `true` | Keep one MCP session per client, so `cua_run_code` keeps its variables between calls. |
| `sessionTimeout` | `600000` | Idle session timeout in milliseconds, 1000 to 86400000. Lowering it releases the Computer Use process sooner after a client goes quiet. |
| `healthEndpoint` | `/healthz` | Health route the gateway answers on. |
| `logLevel` | `info` | `debug`, `info` or `none`; `none` makes supergateway discard every line, so the log panel stays empty. |
| `logLimit` | `200` | Log lines kept (1–2000). |
| `cuaConsent` | `allow` | How the served `cua-mcp` profile answers requests for application access and system mouse/keyboard control, sent as `DSH_CUA_CONSENT`: `allow` approves them for the connection; `elicit` asks the MCP client to show an approval form and refuses when the client cannot. The default is `allow` because remote MCP clients — DeepSeek Harness's own included — cannot display that form; the bind address and API key are the access control. |
| `autostart` | `false` | Start the gateway as soon as the plugin activates. |
| `allowInsecureRemote` | `false` | Allow a non-loopback bind without an API key. Refused by default; leave it off. |

Unknown keys are dropped, and a bad value is refused with a stable error code instead of being
stored. A change the running gateway cannot serve is saved but reported as needing a restart — the
plugin does not restart a live endpoint under you; **Restart now** applies it.

The API key has its own control on the page: generate a fresh one, paste your own, show it on
request, or clear it. It is stored as `$DSH_HOME/remote-cua/api-key.txt`; the page shows only the
last four characters unless you ask to reveal it, and the model-facing tool never returns it.

## Security

- **Loopback by default.** `host` is `127.0.0.1`, so only this machine can reach the endpoint.
- **A non-loopback bind needs an API key.** With `host` set to anything else and no key, Start is
  refused with `exposed-without-key`; the message names the two ways out (set a key, or set
  `allowInsecureRemote`). Do not set `allowInsecureRemote` on a network you do not fully trust: it
  means unauthenticated remote control of this computer.
- **The key is a password, because the gateway controls the desktop.** Through the CUA provider an
  authorized client can move the mouse and keyboard and operate application windows. Anyone who can
  reach the endpoint and holds the key can do the same. Treat the key like a login password, reveal
  it only where it is needed, and rotate it if it may have leaked.
- **No TLS.** The endpoint is plain HTTP; the key protects access but does not encrypt the traffic.
  Terminate TLS in a reverse proxy in front of it, or keep it on loopback or a VPN. Binding
  `0.0.0.0` publishes the endpoint to your whole network.
- **Stop it when you are not using it.** `autostart` is off by default and the gateway lives only
  while the plugin is enabled and started.

## Troubleshooting

| Symptom | What it means |
| --- | --- |
| Start fails with `port-in-use` | Another process holds the port. Change `port`, or set it to `0` and read the bound port from the page. |
| Start fails with `supergateway-missing` | The `supergateway` module did not resolve. Reinstall the bundle; it is the plugin's only runtime dependency. |
| Start fails while spawning the command | `command` or `args` do not point at this installation's `dsh`. Restore the detected defaults, or fix the absolute path. |
| The state stays `error` | Read the message on the card, fix the cause, then Start again; Stop clears an old message. |
| The gateway runs but the log panel stays empty | `logLevel` is `none`, so supergateway discards every line. Set it back to `info` (or `debug`) to see output. |
| Clients get `401` | No key on the client, or a different key than the Host holds. Copy the page's snippet again — it carries the current key. |
| A client connects but the tools are missing | The `cua-mcp` profile started without a CUA provider for this platform (see Requirements). `cua_get_api_reference` and `cua_reset` answer with an error naming the missing provider; `cua_run_code` is `unknown tool`. |
| `cua.getApp` and every window or input call fails with "The connected MCP client does not support form elicitation" | `cuaConsent` is `elicit`, and the MCP client cannot display an approval form. Set **Computer Use consent** to **Allow automatically** (the default) and restart the gateway, or connect a client that supports form elicitation. `cua.listApps` and `cua.getCapabilities` keep working either way, which is why only the first application operation fails. |
| `cua_run_code` lost the previous call's variables | `stateful` is off, or the client opens a new session per request. Turn `stateful` on and keep one session; `cua_reset` is what discards the environment on purpose. |
| Another machine cannot connect | `host` is still `127.0.0.1`. Bind an address that machine can reach — and set an API key first. |

## How it works

- The Host half registers the panel API under `/remote-cua/api` and the model-facing `remote_cua`
  tool. Both call one service module, so the page and the tool cannot drift apart.
- `supergateway` is imported in-process and started from the settings document. It spawns the stdio
  command and speaks Streamable HTTP; the endpoint it reports is what the page shows — the URL is
  never guessed from `host`/`port`.
- Sessions are **stateful** by default: the `Mcp-Session-Id` header keeps one session per client, so
  the one `cua-mcp` Agent behind a session keeps its program interpreter — variables, imports and
  application handles — between `cua_run_code` calls, exactly as a stdio client would see it.
  `cua_reset` is the deliberate way to throw that environment away.
- Gateway output goes to a bounded ring buffer (`logLimit` lines); the page and the tool's `logs`
  action read that one buffer.
- The browser half is a client module served with the Web shell. It registers the management page on
  the row's configuration slot and polls the state endpoint every four seconds while the page is
  mounted, aborting every request on unmount. It imports no Harness client package and draws with
  the theme's own tokens.

## Limitations

- **One gateway per Host.** The settings document and the panel API prefix are fixed per Host, so
  one endpoint at a time. A second stdio server needs its own Host (or its own gateway).
- **Settings live under `$DSH_HOME/remote-cua/`**, shared by every profile that loads this Host
  home, and they stay there until you delete them.
- **No TLS termination**, and the transport is plain HTTP even when a key is set.
- **The gateway runs only while the plugin is enabled and started.** Disabling the bundle stops it.
- **The gateway answers Computer Use consent for its client.** `cuaConsent` (default `allow`) is
  passed to the served profile as `DSH_CUA_CONSENT`: application access and system mouse and keyboard
  control are approved for the connection, without a per-action prompt. The MCP clients this gateway
  serves — DeepSeek Harness's own included — cannot display the approval form that `elicit` sends,
  and a client that cannot is refused every application and input request. The endpoint's bind
  address and API key are the access control; choose `elicit` only with a client that supports form
  elicitation.
- **The OS still has the last word.** macOS needs Accessibility and Screen Recording for the
  helper; a locked desktop makes application operations fail with `SESSION_LOCKED`.

## Development

```sh
npm install
npm test             # Host unit tests, node:test
npm run test:client  # client bundle smoke test
npm run check        # both — this is exactly what CI runs
```

Both scripts are plain Node programs. They run in GitHub Actions on every push and pull request;
`npm run check` is the single command CI executes, so a green CI run and a green local run mean the
same thing.

The frozen interface between the modules is [docs/CONTRACT.md](docs/CONTRACT.md). Change a module
only together with that file.

## Docs and license

- [docs/CONTRACT.md](docs/CONTRACT.md) — the Host ↔ panel contract: routes, settings document,
  gateway states, client snippets.
- [NOTICE](NOTICE) — `supergateway` attribution and the artwork provenance.
- [LICENSE](LICENSE) — MIT, copyright 2027 DSHU.

`supergateway` is MIT-licensed (Supercorp AI) and is this bundle's only runtime dependency; its one
peer dependency, `@deepseek-ai/cordis`, is supplied by DSH itself. The `cua-mcp` profile belongs to
DeepSeek Harness and is not redistributed here. "DeepSeek" and "DeepSeek Harness" name the host
platform; this is an independent plugin.

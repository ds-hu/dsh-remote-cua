# 远程计算机使用网关 · DeepSeek Harness 插件

**远程计算机使用网关 —— 把 `cua-mcp` 的「计算机使用」MCP 服务以 Streamable HTTP 端点提供出去，并在 DSH 的「插件」页里启停、观察。**

DeepSeek Harness 自带 **`cua-mcp`** 这个 profile。`dsh --profile cua-mcp` 是一个用于「计算机使用」的
MCP **stdio** 服务：提供 `cua_get_api_reference`、`cua_run_code`、`cua_reset`，操作的是它所在那台
机器的应用与窗口。stdio 服务必须由客户端在同一台机器上启动——这就排除了另一台电脑、容器、手机上
的客户端。

本 bundle 在 Harness Host 内部补上这一步：在 Host 进程里运行
[`supergateway`](https://github.com/supercorp-ai/supergateway)，把这个 stdio 服务放到
**Streamable HTTP** 端点后面，并给你一个页面——「插件」→ 本 bundle 所在行 →
**配置 远程计算机使用网关**——在这里启停、查看端点、复制可直接粘贴的客户端配置、测试连接、读日志。

除了你发往所配置端点的流量，没有任何东西会被转发出去。

## 能做什么

- **在进程内运行网关。** `supergateway` 以库的方式导入——不是它的 CLI，也没有额外安装步骤。
  它拉起配置好的 stdio 命令（默认是本安装的 `dsh` 加 `--profile cua-mcp`），并在
  `http://<host>:<port>/<serverPath>/mcp` 提供服务。
- **管理页就在本 bundle 的行上。** 启动、停止、重启；观察
  `stopped → starting → running → stopping → stopped`（或 `error`）状态；查看监听地址与真实端点
  URL；读取非致命告警。
- **可直接粘贴的客户端配置。** Claude Code、Codex 与通用 `mcpServers` JSON 三份；内容已带上当前
  API Key 与网关要求的请求头，复制即可，不用手抄。
- **真实的连接测试。**「测试端点」会向运行中的网关发起一次 MCP 初始化握手，列出它实际应答的工具，
  并给出往返延迟。
- **有上限的日志。** 网关输出保留在 `logLimit` 行以内，可在页面上清空，不必常开终端。
- **一份设置文档。** 保存在 `$DSH_HOME/remote-cua/`，从页面保存；保存不会改写你的 profile patch。
- **给模型用的 Host 工具。** `remote_cua` 把同样的操作交给 agent——`status`、`start`、`stop`、
  `restart`、`probe`、`logs`、`configure`——且永不返回 API Key。

## 不做什么

- 它不是把 DSH Web GUI 暴露到外网，也不是远程 shell。端点只是一个 MCP 服务，暴露三个 `cua-mcp`
  工具，别的都没有。
- 它不创建、不配置、不校验 `cua-mcp` profile。这个 profile 由 DSH 自带；本插件只是把
  `dsh --profile cua-mcp` 作为子进程运行，并把日志给你看。
- 它不给 `cua-mcp` 本身加鉴权。下面说的 API Key 保护的是本网关的端点。

## 环境要求

- **DSH** `0.4.0-rc.1` 或 0.4 线内的更新版本——`engines.dsh: ^0.4.0-rc.1`。这就是端到端验证所跑的版本；
  更旧的 0.3 线会在安装时被拒绝，而不是半可用地装上。
- **Node.js** 20 或更新版本。
- **本机有一个可用的 `cua-mcp` profile。** 先在终端跑一次 `dsh --profile cua-mcp`，确认它能列出
  `cua_get_api_reference`、`cua_run_code`、`cua_reset`。首次启动会按模板创建该 profile。
- **本平台有 CUA provider**，`cua_run_code` 才真的能做事：DSH 自带的 macOS 与原生 Windows
  provider。在其他 Host 上，profile 会以「没有 provider」的状态启动：仍然列出参考与重置两个工具，
  调用时返回标明缺少 provider 的错误，而 `cua_run_code` 是 `unknown tool`。macOS 上要先给 helper
  授予「辅助功能」与「屏幕录制」权限。

## 安装

在 DSH Web GUI 里（推荐）：打开「插件」，点「添加插件」，输入 `@ds-hu/dsh-remote-cua`，然后
「安装」，DSH 提示时再点「立即启用」。之后它出现在加载了它的 profile 的插件列表里。

在终端里，也可以用 profile 自己的依赖安装同一个包：

```sh
dsh plugin --profile <name> add @ds-hu/dsh-remote-cua
```

这条命令会在 profile 目录里转发给 pnpm，所以它只安装包，不会替你选中 bundle。最后仍要在「插件」里
启用该 bundle，或者把 `@ds-hu/dsh-remote-cua` 加进 `$DSH_HOME/profiles/<name>/package.json` 的
`dsh.profile.bundles` 再重新加载 profile。运行中的 `dsh web` 在启用 HMR 时会即时生效，否则需要
重启。

## 第一次运行

1. 在「插件」里启用 bundle；它的行会出现在该 bundle 的卡片里。
2. 打开该行的配置控件——**配置 远程计算机使用网关**，管理页随之打开。
3. 检查命令。默认是本安装的 `node` 可执行文件和 `<dsh>/lib/bin.js --profile cua-mcp`。默认值从
   运行中的 Harness 探测而来，正常安装无需修改；移动过的安装或源码检出需要修正 `command` 与
   `args`。
4. 点「启动」。状态从 `starting` 走到 `running`，端点出现：`http://127.0.0.1:8787/cua-mcp/mcp`。
5. 点一次「测试端点」。这次探测会完成初始化，并列出端点实际应答的工具——profile 正常时就是
   `cua-mcp` 的三个工具。然后复制端点或其中一份客户端配置。

网关运行在 Harness Host 里，因此关掉这个页面或浏览器标签后它仍在提供服务：行内的状态卡反映的是服务端状态，而不是只在 GUI 打开时才有效的开关。

## 连接客户端

页面按当前设置生成三份配置：**Claude Code**（JSON）、**Codex**（TOML）和通用的
**`mcpServers`** 条目。设置了 API Key 时，它们会以 `Authorization: Bearer` 头带上 Key——复制
即可，不要手抄；轮换 Key 之后重新复制一次。

### Claude Code

回环端点且未设 Key 时：

```sh
claude mcp add --transport http cua-mcp http://127.0.0.1:8787/cua-mcp/mcp
```

设置了 Key 时，用 `--header "Authorization: Bearer <key>"` 加上鉴权头，或者直接粘贴页面的 JSON
条目：`claude mcp add-json cua-mcp '<页面给出的 JSON>'`。这份 JSON 也正是一个项目 `.mcp.json`
里 `mcpServers` 下的对象。

### Codex

把页面的 TOML 条目粘贴进 `~/.codex/config.toml`：

```toml
[mcp_servers.cua-mcp]
url = "http://127.0.0.1:8787/cua-mcp/mcp"
```

设了 API Key 时，页面的条目会按 Codex 的写法多一行
`http_headers = { Authorization = "Bearer <key>" }`；没有 Key 就没有这行。如果希望 Codex 在发出
第一次模型请求前就等到这个服务，可以照 `cua-mcp` 文档再加 `required = true`。

### 通用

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

Key 由页面填好；没有设置 Key 时不会出现 `headers`。

如果客户端按名字允许工具，三个都要允许：被拒掉 `cua_get_api_reference` 的模型拿不到 `cua` API
参考，也就写不出可用的程序。

## 设置项

所有设置都在页面上编辑，保存在 `$DSH_HOME/remote-cua/settings.json`。本 bundle 的
`cordis.patch.yml` 里那行 Loader 是刻意不带配置的。

| 设置 | 默认值 | 含义 |
| --- | --- | --- |
| `serverName` | `cua-mcp` | 被代理服务的名字：客户端片段里的 `mcpServers` 键，也是默认的 URL 路径段。 |
| `command` | 本 Harness 的 `node` | 运行 stdio MCP 服务的程序。 |
| `args` | `<dsh>/lib/bin.js --profile cua-mcp` | 传给该程序的参数。 |
| `cwd` | 空 | stdio 服务的工作目录；留空则继承 Host 的工作目录。 |
| `env` | `{}` | 给 stdio 服务的额外环境变量，例如 `DSH_HOME`、`DSH_CUA_WORKSPACE`。值为空的项会被丢弃；在这里写 `DSH_CUA_CONSENT` 会覆盖 `cuaConsent`。 |
| `host` | `127.0.0.1` | 监听地址，默认只监听回环。 |
| `port` | `8787` | 监听端口；`0` 表示自动挑一个空闲端口，页面会显示实际绑定的端口。 |
| `serverPath` | `cua-mcp` | 网关提供服务的路径段；留空使用库的默认值。 |
| `stateful` | `true` | 每个客户端保持一个 MCP 会话，`cua_run_code` 才能保留上次调用的变量。 |
| `sessionTimeout` | `600000` | 空闲会话超时（毫秒），取值 1000–86400000；调小可在客户端静默后更快释放「计算机使用」进程。 |
| `healthEndpoint` | `/healthz` | 网关应答的健康检查路径。 |
| `logLevel` | `info` | `debug`、`info` 或 `none`；设为 `none` 时 supergateway 会丢弃每一行，页面上的日志面板会一直是空的。 |
| `logLimit` | `200` | 保留的日志行数（1–2000）。 |
| `cuaConsent` | `allow` | 网关启动的 `cua-mcp` 进程如何回应应用访问与系统键鼠控制请求，作为 `DSH_CUA_CONSENT` 传给子进程：`allow` 为本连接自动批准；`elicit` 向 MCP 客户端索取表单确认，客户端无法显示表单时就拒绝。默认 `allow`，因为远程 MCP 客户端（包括 DeepSeek Harness 自己的）都无法显示该表单；访问控制由监听地址与 API Key 承担。 |
| `autostart` | `false` | 插件激活时立即启动网关。 |
| `allowInsecureRemote` | `false` | 允许在没有 API Key 时绑定非回环地址。默认拒绝，建议保持关闭。 |

未知字段会被丢弃；非法值会被拒绝并给出稳定的错误码，而不会写入。运行中的网关无法直接应用的修改会
保存下来并标记为需要重启——插件不会在你不知情时重启一个正在服务的端点，点页面上的「立即重启」即可
应用。

API Key 在页面上有独立控件：生成新的、粘贴自己的、按需显示、清除。它保存在
`$DSH_HOME/remote-cua/api-key.txt`；页面平时只显示后四位，除非你明确要求显示；模型侧工具永不
返回它。

## 安全

- **默认只监听回环。** `host` 是 `127.0.0.1`，只有本机能访问端点。
- **监听非回环地址必须设 API Key。** `host` 改成别的地址又没有 Key 时，启动会被拒绝
  （`exposed-without-key`），错误信息会点明两条出路（设 Key，或打开 `allowInsecureRemote`）。不要
  在你不完全信任的网络里打开 `allowInsecureRemote`：它的含义是「无需认证即可远程控制这台电脑」。
- **这个 Key 就是密码，因为网关控制的是桌面。** 通过 CUA provider，获得授权的客户端可以移动
  鼠标、敲键盘、操作应用窗口；任何能访问端点并持有 Key 的人都能做同样的事。把 Key 当登录密码
  对待，只在需要的地方显示，怀疑泄露就轮换。
- **没有 TLS。** 端点是明文 HTTP；Key 保护的是访问权，不加密流量。要对外提供服务，在前面用反向
  代理终止 TLS；否则就留在回环或 VPN 里。绑定 `0.0.0.0` 等于把端点发布给整个网络。
- **不用的时候就停掉。** `autostart` 默认关闭，网关只在插件启用且已启动期间存在。

## 故障排查

| 现象 | 含义与处理 |
| --- | --- |
| 启动报 `port-in-use` | 端口被别的进程占用。改 `port`，或设为 `0` 再从页面读取实际端口。 |
| 启动报 `supergateway-missing` | `supergateway` 模块没解析到。重新安装本 bundle——它是插件唯一的运行时依赖。 |
| 启动时在拉起命令这一步失败 | `command` 或 `args` 没指向本安装的 `dsh`。恢复探测到的默认值，或修正绝对路径。 |
| 状态停在 `error` | 看卡片上的消息，修好原因再启动；停止会清掉旧消息。 |
| 网关在运行，但日志面板一直是空的 | `logLevel` 被设成了 `none`，supergateway 会丢弃每一行输出。改回 `info`（或 `debug`）才能看到日志。 |
| 客户端拿到 `401` | 客户端没带 Key，或 Key 与 Host 里的不一致。重新复制页面上的片段——它带的是当前 Key。 |
| 客户端连上了但没有工具 | `cua-mcp` profile 在本平台以「没有 provider」的状态启动（见「环境要求」）。`cua_get_api_reference` 与 `cua_reset` 会返回标明缺少 provider 的错误，`cua_run_code` 是 `unknown tool`。 |
| `cua.getApp` 以及窗口、截图、输入操作报「The connected MCP client does not support form elicitation」 | `cuaConsent` 被设成了 `elicit`，而当前 MCP 客户端无法显示授权表单。把「计算机使用授权」改回「自动允许」（默认值）并重启网关，或换用支持表单确认的客户端。`cua.listApps`、`cua.getCapabilities` 两种模式下都正常，所以现象总是从第一次操作应用才开始失败。 |
| `cua_run_code` 丢了上次调用的变量 | `stateful` 被关掉了，或者客户端每个请求都开新会话。打开 `stateful` 并保持同一个会话；要主动丢弃环境请用 `cua_reset`。 |
| 另一台机器连不上 | `host` 还是 `127.0.0.1`。改成那台机器能访问的地址——并且先设好 API Key。 |

## 工作原理

- Host 端在 `/remote-cua/api` 下注册面板 API，并注册给模型用的 `remote_cua` 工具。两者都调用同
  一个 service 模块，所以页面和工具不会出现两套行为。
- `supergateway` 以进程内库的方式导入，按设置文档启动。它负责拉起 stdio 命令并对外提供
  Streamable HTTP；页面显示的端点就是它报告的地址——不会用 `host`/`port` 去猜。
- 会话默认是**有状态**的：`Mcp-Session-Id` 让每个客户端保持一个会话，于是会话背后那一个
  `cua-mcp` Agent 在多次 `cua_run_code` 之间保留它的程序解释器——变量、import、应用句柄——与
  stdio 客户端看到的一致。要主动丢弃这个环境，用 `cua_reset`。
- 网关输出进入有上限的环形缓冲（`logLimit` 行）；页面与工具的 `logs` 动作读的是同一份缓冲。
- 浏览器端是一个随 Web shell 提供的 client module：把管理页注册到该行的配置槽，页面挂载期间每
  4 秒轮询一次状态端点，卸载时中止所有请求。它不导入任何 Harness Client 包，配色只用主题 token。

## 已知限制

- **每个 Host 只有一个网关。** 设置文档与面板 API 前缀都按 Host 固定，同一时间只服务一个端点；
  要跑第二个 stdio 服务，需要另一个 Host（或另一套网关）。
- **设置保存在 `$DSH_HOME/remote-cua/`**，凡是加载这个 Harness home 的 profile 共用同一份，直到
  你手动删除。
- **不做 TLS 终止**；即使设了 Key，传输仍是明文 HTTP。
- **网关只在插件启用且已启动期间运行。** 禁用 bundle 就会停止。
- **网关替客户端回答「计算机使用」授权。** `cuaConsent`（默认 `allow`）会作为 `DSH_CUA_CONSENT`
  传给受服务的 profile：应用访问与系统键鼠控制对本连接自动批准，不再逐次询问。本网关面向的 MCP
  客户端（包括 DeepSeek Harness 自己的）无法显示 `elicit` 发出的授权表单，而客户端一旦不能显示，
  所有应用与输入请求都会被拒绝。访问控制由监听地址与 API Key 承担；只有确知客户端支持表单确认时
  才选 `elicit`。
- **最终仍由操作系统决定。** macOS 需要给 helper 授予辅助功能与屏幕录制；桌面锁屏时应用操作
  会以 `SESSION_LOCKED` 失败。

## 开发与测试

```sh
npm install
npm test             # Host 单元测试，node:test
npm run test:client  # client bundle 冒烟测试
npm run check        # 上面两条，也正是 CI 执行的命令
```

两个脚本都是普通 Node 程序。每次 push 与 pull request 都会在 GitHub Actions 里运行；CI 只执行
`npm run check`，所以 CI 绿与本地绿是同一件事。

模块之间冻结的接口见 [docs/CONTRACT.md](docs/CONTRACT.md)。改模块必须同时改那份文件。

## 文档与许可

- [docs/CONTRACT.md](docs/CONTRACT.md) —— Host ↔ 面板契约：路由、设置文档、网关状态、客户端片段。
- [NOTICE](NOTICE) —— `supergateway` 归属与插画来源。
- [LICENSE](LICENSE) —— MIT，版权 2027 DSHU。

`supergateway` 采用 MIT 许可（Supercorp AI），是本 bundle 唯一的运行时依赖；它唯一的 peer 依赖
`@deepseek-ai/cordis` 由 DSH 自身提供。`cua-mcp` profile 属于 DeepSeek Harness，不在此重新
分发。DeepSeek 与 DeepSeek Harness 是宿主平台的名字；本插件是独立项目。

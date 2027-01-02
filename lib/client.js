window.__ModuleLoader__.load({
	id: "@ds-hu/dsh-remote-cua",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		const react = require("react");
		const { useState, useEffect, useRef, useCallback } = react;
		const h = react.createElement;

		const PACKAGE_ID = "@ds-hu/dsh-remote-cua";
		/** Loader row whose native configuration page this browser half fills. */
		const ROW_ID = "dsh-remote-cua";
		/** Slot key the Web shell matches: bundle package name + Loader row id. */
		const ROW_CONFIG_KEY = PACKAGE_ID + "#" + ROW_ID;
		const SLOT_NAME = "plugins.row.config";
		const NS = "remoteCua";
		const API_BASE = "/remote-cua/api";
		const POLL_MS = 4000;
		const COPY_FEEDBACK_MS = 1600;

		/**
		 * Every route this panel calls, in one place.
		 *
		 * The panel talks to exactly one Host prefix; keeping the paths together
		 * makes the frozen route table in docs/CONTRACT.md greppable from the UI
		 * side, and means a route rename touches one line instead of a dozen
		 * hand-written strings.
		 */
		const ROUTES = {
			state: "/state",
			start: "/start",
			stop: "/stop",
			restart: "/restart",
			probe: "/probe",
			settings: "/settings",
			defaults: "/defaults",
			key: "/key",
			clients: "/clients",
			logs: "/logs",
		};

		/** Gateway lifecycle states the Host can report. */
		const STATE_KEYS = {
			stopped: "state.stopped",
			starting: "state.starting",
			running: "state.running",
			stopping: "state.stopping",
			error: "state.error",
		};

		/** `logLevel` values the settings document accepts, in menu order. */
		const LOG_LEVELS = ["debug", "info", "none"];
		const LOG_LEVEL_KEYS = {
			debug: "settings.logLevel.debug",
			info: "settings.logLevel.info",
			none: "settings.logLevel.none",
		};

		/** `cuaConsent` values the settings document accepts, in menu order. */
		const CUA_CONSENT_MODES = ["allow", "elicit"];
		const CUA_CONSENT_KEYS = {
			allow: "settings.cuaConsent.allow",
			elicit: "settings.cuaConsent.elicit",
		};

		/** Success copy for each gateway action, keyed by the action name. */
		const ACTION_NOTICE = {
			start: "notice.started",
			stop: "notice.stopped",
			restart: "notice.restarted",
		};
		/** Failure copy for each gateway action. */
		const ACTION_FAILURE = {
			start: "notice.startFailed",
			stop: "notice.stopFailed",
			restart: "notice.restartFailed",
		};

		/* ================================================================ */
		/* runtime state shared with the disposer                            */
		/* ================================================================ */

		/** The locale translator; tests may swap it through setTestRuntime. */
		let tt = (key) => key;
		/** The stylesheet node this module owns, if it has mounted one. */
		let cssTag = null;
		/** Last accepted `/state` payload, so a re-mount paints instantly. */
		let stateCache = null;
		/** Every timer this module owns (poll intervals and copy feedback). */
		const timers = new Set();
		/** Every fetch controller this module owns, so disposal aborts them. */
		const liveRequests = new Set();
		/** Source of stable ids for environment variable rows. */
		let envSeq = 0;
		/** Source of stable ids for the section headings' aria wiring. */
		let sectionSeq = 0;

		/**
		 * Translate one key, substituting `{name}` placeholders.
		 *
		 * A real translator already substitutes; when it is missing (tests, or a
		 * locale service older than this build) the key's own placeholders are
		 * filled in, so a template never renders raw braces.
		 * @param {string} key - dictionary key.
		 * @param {object} [params] - placeholder values.
		 * @returns {string} the visible text.
		 */
		function t(key, params) {
			const raw = tt(key, params);
			if (raw === key && params) {
				let out = key;
				for (const name of Object.keys(params)) out = out.split("{" + name + "}").join(String(params[name]));
				return out;
			}
			return raw;
		}

		/**
		 * Swap the module-level translator for tests, so a render test can assert
		 * the English copy without a locale service.
		 * @param {(key: string, params?: object) => string} translate - translate function.
		 * @returns {() => void} restores the previous translator.
		 */
		function setTestRuntime(translate) {
			const previous = tt;
			tt = translate;
			return () => {
				tt = previous;
			};
		}

		/**
		 * Schedule a callback this module owns.
		 *
		 * Timers are tracked so plugin disposal can cancel a pending copy
		 * confirmation even if the component that started it never unmounts
		 * cleanly (a crashed panel, for instance).
		 * @param {() => void} fn - callback.
		 * @param {number} ms - delay in milliseconds.
		 * @returns {any} the timer handle.
		 */
		function later(fn, ms) {
			const id = setTimeout(() => {
				timers.delete(id);
				fn();
			}, ms);
			timers.add(id);
			return id;
		}

		/**
		 * Cancel a timer started with `later` or `setInterval`.
		 * @param {any} id - timer handle; falsy handles are ignored.
		 * @returns {void}
		 */
		function clearTimer(id) {
			if (!id) return;
			clearTimeout(id);
			timers.delete(id);
		}

		/**
		 * Release everything the module owns: timers first, then in-flight
		 * requests, so an abort never triggers a handler that then re-arms a poll.
		 * Idempotent, and safe to call while nothing is mounted.
		 * @returns {void}
		 */
		function disposeRuntime() {
			for (const timer of timers) clearTimeout(timer);
			timers.clear();
			for (const controller of liveRequests) {
				try {
					controller.abort();
				} catch {
					/* an aborted controller cannot fail twice */
				}
			}
			liveRequests.clear();
		}

		/* ================================================================ */
		/* dictionaries                                                      */
		/* ================================================================ */

		const zh = {
			"page.loading": "正在读取网关状态…",
			"page.footerHint": "端点启动后，模型与其他 MCP 客户端都可以通过 Streamable HTTP 调用 Computer Use 工具。",
			"page.unreachable": "无法读取 Host 状态，请确认 DSH Host 正在运行。",
			"state.stopped": "已停止",
			"state.starting": "启动中",
			"state.running": "运行中",
			"state.stopping": "停止中",
			"state.error": "异常",
			"state.unknown": "未知",
			"status.title": "网关状态",
			"status.bind": "监听地址",
			"status.endpoint": "端点 URL",
			"status.health": "健康检查",
			"status.startedAt": "启动时间",
			"status.uptime": "已运行",
			"status.gatewayLib": "supergateway",
			"status.serversOne": "已挂载服务",
			"status.serversMany": "已挂载服务",
			"status.errorCode": "错误码：{code}",
			"status.source.module": "进程内模块",
			"status.source.unknown": "来源未知",
			"action.start": "启动",
			"action.starting": "启动中…",
			"action.stop": "停止",
			"action.stopping": "停止中…",
			"action.restart": "重启",
			"action.restarting": "重启中…",
			"action.refresh": "刷新",
			"actions.label": "网关操作",
			"banner.loadFailed": "无法读取状态：{message}",
			"banner.stale": "正在显示上次成功读取的状态。",
			"banner.insecureTitle": "端点暴露在本机之外，且没有 API Key",
			"banner.insecureBody": "{address} 不是回环地址，任何能访问它的客户端都可以直接调用 Computer Use。请设置 API Key、把监听地址改回 127.0.0.1，或显式允许不安全的远程访问。",
			"banner.insecureAllowed": "已允许不安全的远程访问：{address} 上没有任何鉴权。",
			"banner.restartRequired": "网关仍在使用旧设置，重启后新设置才会生效。",
			"notice.started": "网关已启动。",
			"notice.stopped": "网关已停止。",
			"notice.restarted": "网关已重启。",
			"notice.startFailed": "启动失败：{message}",
			"notice.stopFailed": "停止失败：{message}",
			"notice.restartFailed": "重启失败：{message}",
			"notice.settingsSaved": "设置已保存。",
			"notice.settingsFailed": "保存设置失败：{message}",
			"notice.defaultsLoaded": "已载入默认值，保存后生效。",
			"notice.defaultsFailed": "无法读取默认值：{message}",
			"notice.keyGenerated": "已生成新的 API Key，需要查看时点击「显示」。",
			"notice.keyFailed": "API Key 操作失败：{message}",
			"notice.keyCleared": "API Key 已清除。",
			"notice.logsCleared": "日志已清空。",
			"notice.logsFailed": "清空日志失败：{message}",
			"notice.dismiss": "关闭提示",
			"copy.action": "复制",
			"copy.copied": "已复制",
			"copy.failed": "复制失败",
			"copy.ariaLabel": "复制{label}",
			"probe.title": "端点测试",
			"probe.description": "向网关发起一次 MCP 初始化握手，确认这个端点真的能响应。",
			"probe.action": "测试端点",
			"probe.running": "测试中…",
			"probe.ok": "端点可用",
			"probe.failed": "端点不可用",
			"probe.latency": "延迟 {ms} ms",
			"probe.protocol": "协议版本",
			"probe.protocolUnknown": "未协商",
			"probe.tools": "返回工具",
			"probe.noTools": "网关没有返回任何工具。",
			"probe.notTested": "尚未测试。",
			"probe.lastProbe": "上次探测到的工具",
			"probe.error": "错误：{message}",
			"clients.title": "客户端配置",
			"clients.description": "包含当前 API Key 的即用配置，复制到对应客户端就能连接。",
			"clients.idle": "点击「生成配置」，按当前设置和 API Key 生成配置。",
			"clients.needsRunning": "网关运行后才能生成配置。",
			"clients.action": "生成配置",
			"clients.reload": "重新生成",
			"clients.loading": "正在生成…",
			"clients.empty": "网关没有提供可用的客户端配置。",
			"clients.failed": "读取客户端配置失败：{message}",
			"clients.noKey": "尚未设置 API Key，下面的配置不带鉴权头。",
			"clients.unnamed": "未命名配置",
			"settings.title": "网关设置",
			"settings.description": "保存后写入 Host 的设置文件；正在运行的网关需要重启才会采用新设置。",
			"settings.save": "保存设置",
			"settings.saving": "保存中…",
			"settings.loadDefaults": "载入默认值",
			"settings.loadingDefaults": "读取中…",
			"settings.unsaved": "有未保存的修改",
			"settings.restartNow": "立即重启",
			"settings.command": "启动命令",
			"settings.commandHint": "stdio MCP 服务的可执行文件，默认使用当前 Node。",
			"settings.args": "启动参数",
			"settings.argsHint": "每行一个参数，空行会被忽略。",
			"settings.cwd": "工作目录",
			"settings.cwdHint": "留空则继承 Host 的工作目录。",
			"settings.env": "额外环境变量",
			"settings.envHint": "只列出需要追加的变量，其余继承 Host 环境。",
			"settings.envKey": "变量名",
			"settings.envValue": "值",
			"settings.envAdd": "添加变量",
			"settings.envRemove": "删除这个变量",
			"settings.envEmpty": "尚未添加环境变量。",
			"settings.envInvalid": "这些变量名不能包含 = 或空字符：{keys}",
			"settings.serverName": "服务名",
			"settings.serverNameHint": "同时用作 URL 路径和 mcpServers 的键。",
			"settings.host": "监听地址",
			"settings.hostHint": "默认只监听本机回环地址。",
			"settings.port": "端口",
			"settings.portHint": "0 表示由系统分配空闲端口。",
			"settings.serverPath": "服务路径",
			"settings.serverPathHint": "留空则使用 supergateway 的默认路径。",
			"settings.stateful": "有状态会话",
			"settings.statefulHint": "为每个客户端维持独立的 MCP 会话。",
			"settings.sessionTimeout": "会话超时（毫秒）",
			"settings.sessionTimeoutHint": "1000 到 86400000 毫秒；调小可在客户端静默后更快释放「计算机使用」进程。",
			"settings.healthEndpoint": "健康检查路径",
			"settings.logLevel": "日志级别",
			"settings.logLevel.debug": "调试",
			"settings.logLevel.info": "信息",
			"settings.logLevel.none": "关闭",
			"settings.cuaConsent": "计算机使用授权",
			"settings.cuaConsentHint": "网关启动的 cua-mcp 进程如何回应应用访问与系统键鼠控制请求。自动允许表示每一台连上这个端点的客户端都能直接操作桌面——访问控制由监听地址与 API Key 承担。",
			"settings.cuaConsentHintElicit": "只有支持表单确认的 MCP 客户端才能回答授权询问；DeepSeek Harness 自己的 MCP 客户端不支持，因此凡是需要应用访问或键鼠控制的调用都会被拒绝。",
			"settings.cuaConsent.allow": "自动允许",
			"settings.cuaConsent.elicit": "询问 MCP 客户端",
			"settings.logLimit": "日志上限",
			"settings.logLimitHint": "1 到 2000 条。",
			"settings.autostart": "随 Host 启动",
			"settings.autostartHint": "Host 启动时自动拉起网关。",
			"settings.allowInsecureRemote": "允许不安全的远程访问",
			"settings.allowInsecureRemoteHint": "允许在非回环地址上无 API Key 启动，请谨慎开启。",
			"key.title": "API Key",
			"key.description": "保护端点访问；生成的 Key 会写进客户端配置。",
			"key.set": "已设置（{hint}）",
			"key.unset": "未设置",
			"key.generate": "生成",
			"key.generating": "生成中…",
			"key.reveal": "显示",
			"key.hide": "隐藏",
			"key.revealing": "读取中…",
			"key.clear": "清除",
			"key.clearing": "清除中…",
			"key.revealedOnce": "只在本次显示，重新加载页面后再次隐藏。",
			"key.copyLabel": "API Key",
			"logs.title": "网关日志",
			"logs.count": "{count} 条",
			"logs.empty": "暂无日志。",
			"logs.clear": "清空",
			"logs.clearing": "清空中…",
			"logs.level.debug": "调试",
			"logs.level.info": "信息",
			"logs.level.error": "错误",
			"env.line": "DSH {dshVersion} · Node {node} · {platform} · 数据目录 {dataDir}",
			"unit.day": "{n} 天",
			"unit.hour": "{n} 小时",
			"unit.minute": "{n} 分",
			"unit.second": "{n} 秒",
			"duration.ltSecond": "不到 1 秒",
			"common.unknownError": "未知错误",
		};

		const en = {
			"page.loading": "Reading gateway state…",
			"page.footerHint": "Once the endpoint runs, the model and any other MCP client can call the Computer Use tools over Streamable HTTP.",
			"page.unreachable": "Cannot read Host state; check that the DSH Host is running.",
			"state.stopped": "Stopped",
			"state.starting": "Starting",
			"state.running": "Running",
			"state.stopping": "Stopping",
			"state.error": "Error",
			"state.unknown": "Unknown",
			"status.title": "Gateway status",
			"status.bind": "Bind address",
			"status.endpoint": "Endpoint URL",
			"status.health": "Health check",
			"status.startedAt": "Started at",
			"status.uptime": "Uptime",
			"status.gatewayLib": "supergateway",
			"status.serversOne": "Mounted server",
			"status.serversMany": "Mounted servers",
			"status.errorCode": "Code: {code}",
			"status.source.module": "in-process module",
			"status.source.unknown": "source unknown",
			"action.start": "Start",
			"action.starting": "Starting…",
			"action.stop": "Stop",
			"action.stopping": "Stopping…",
			"action.restart": "Restart",
			"action.restarting": "Restarting…",
			"action.refresh": "Refresh",
			"actions.label": "Gateway actions",
			"banner.loadFailed": "Cannot read state: {message}",
			"banner.stale": "Showing the last successful read.",
			"banner.insecureTitle": "Endpoint is exposed beyond loopback without an API key",
			"banner.insecureBody": "{address} is not a loopback address, so any client that can reach it can drive Computer Use. Set an API key, move the bind address back to 127.0.0.1, or explicitly allow insecure remote access.",
			"banner.insecureAllowed": "Insecure remote access is allowed: {address} has no authentication.",
			"banner.restartRequired": "The running gateway still uses the previous settings; restart to apply them.",
			"notice.started": "Gateway started.",
			"notice.stopped": "Gateway stopped.",
			"notice.restarted": "Gateway restarted.",
			"notice.startFailed": "Could not start: {message}",
			"notice.stopFailed": "Could not stop: {message}",
			"notice.restartFailed": "Could not restart: {message}",
			"notice.settingsSaved": "Settings saved.",
			"notice.settingsFailed": "Could not save settings: {message}",
			"notice.defaultsLoaded": "Defaults loaded; save to apply them.",
			"notice.defaultsFailed": "Cannot read the defaults: {message}",
			"notice.keyGenerated": "A new API key was generated. Press Show when you need to see it.",
			"notice.keyFailed": "API key operation failed: {message}",
			"notice.keyCleared": "API key cleared.",
			"notice.logsCleared": "Logs cleared.",
			"notice.logsFailed": "Could not clear the logs: {message}",
			"notice.dismiss": "Dismiss",
			"copy.action": "Copy",
			"copy.copied": "Copied",
			"copy.failed": "Copy failed",
			"copy.ariaLabel": "Copy {label}",
			"probe.title": "Endpoint test",
			"probe.description": "Runs one MCP initialize handshake against the gateway to confirm the endpoint really answers.",
			"probe.action": "Test endpoint",
			"probe.running": "Testing…",
			"probe.ok": "Endpoint is healthy",
			"probe.failed": "Endpoint is not healthy",
			"probe.latency": "{ms} ms",
			"probe.protocol": "Protocol version",
			"probe.protocolUnknown": "Not negotiated",
			"probe.tools": "Tools returned",
			"probe.noTools": "The gateway returned no tools.",
			"probe.notTested": "Not tested yet.",
			"probe.lastProbe": "Tools from the last probe",
			"probe.error": "Error: {message}",
			"clients.title": "Client configuration",
			"clients.description": "Ready-to-paste configuration carrying the current API key; copy it into the matching client.",
			"clients.idle": "Press Generate config to build the snippets from the current settings and API key.",
			"clients.needsRunning": "Generate this once the gateway is running.",
			"clients.action": "Generate config",
			"clients.reload": "Generate again",
			"clients.loading": "Generating…",
			"clients.empty": "The gateway offers no client configuration.",
			"clients.failed": "Cannot read the client configuration: {message}",
			"clients.noKey": "No API key is set, so the snippets below carry no authentication header.",
			"clients.unnamed": "Unnamed config",
			"settings.title": "Gateway settings",
			"settings.description": "Saved to the Host settings file; a running gateway needs a restart to adopt them.",
			"settings.save": "Save settings",
			"settings.saving": "Saving…",
			"settings.loadDefaults": "Load defaults",
			"settings.loadingDefaults": "Loading…",
			"settings.unsaved": "Unsaved changes",
			"settings.restartNow": "Restart now",
			"settings.command": "Command",
			"settings.commandHint": "Executable of the stdio MCP server; defaults to the current Node.",
			"settings.args": "Arguments",
			"settings.argsHint": "One argument per line; blank lines are ignored.",
			"settings.cwd": "Working directory",
			"settings.cwdHint": "Empty inherits the Host working directory.",
			"settings.env": "Extra environment",
			"settings.envHint": "List only the variables to add; the rest is inherited from the Host.",
			"settings.envKey": "Name",
			"settings.envValue": "Value",
			"settings.envAdd": "Add variable",
			"settings.envRemove": "Remove this variable",
			"settings.envEmpty": "No extra variables yet.",
			"settings.envInvalid": "These names may not contain = or a NUL character: {keys}",
			"settings.serverName": "Server name",
			"settings.serverNameHint": "Used as the URL path and as the mcpServers key.",
			"settings.host": "Bind address",
			"settings.hostHint": "Listens on the loopback address by default.",
			"settings.port": "Port",
			"settings.portHint": "0 lets the system pick a free port.",
			"settings.serverPath": "Server path",
			"settings.serverPathHint": "Empty uses the supergateway default path.",
			"settings.stateful": "Stateful sessions",
			"settings.statefulHint": "Keeps one MCP session per client.",
			"settings.sessionTimeout": "Session timeout (ms)",
			"settings.sessionTimeoutHint": "1000 to 86400000 ms; lowering it releases the Computer Use process sooner after a client goes quiet.",
			"settings.healthEndpoint": "Health endpoint",
			"settings.logLevel": "Log level",
			"settings.logLevel.debug": "Debug",
			"settings.logLevel.info": "Info",
			"settings.logLevel.none": "Off",
			"settings.cuaConsent": "Computer Use consent",
			"settings.cuaConsentHint": "How the cua-mcp process this gateway starts answers requests for application access and system mouse/keyboard control. Allow automatically means every client of this endpoint can operate the desktop — the bind address and API key are the access control.",
			"settings.cuaConsentHintElicit": "Only MCP clients that can display approval forms can answer. DeepSeek Harness's own MCP client cannot, so every application or system-input request is refused instead.",
			"settings.cuaConsent.allow": "Allow automatically",
			"settings.cuaConsent.elicit": "Ask the MCP client",
			"settings.logLimit": "Log limit",
			"settings.logLimitHint": "Between 1 and 2000 entries.",
			"settings.autostart": "Start with the Host",
			"settings.autostartHint": "Brings the gateway up when the Host starts.",
			"settings.allowInsecureRemote": "Allow insecure remote access",
			"settings.allowInsecureRemoteHint": "Starts on a non-loopback address without an API key. Enable with care.",
			"key.title": "API key",
			"key.description": "Protects the endpoint; the generated key is included in the client configuration.",
			"key.set": "Set ({hint})",
			"key.unset": "Not set",
			"key.generate": "Generate",
			"key.generating": "Generating…",
			"key.reveal": "Show",
			"key.hide": "Hide",
			"key.revealing": "Reading…",
			"key.clear": "Clear",
			"key.clearing": "Clearing…",
			"key.revealedOnce": "Shown for this visit only; hidden again after a reload.",
			"key.copyLabel": "API key",
			"logs.title": "Gateway logs",
			"logs.count": "{count} entries",
			"logs.empty": "No log entries yet.",
			"logs.clear": "Clear",
			"logs.clearing": "Clearing…",
			"logs.level.debug": "debug",
			"logs.level.info": "info",
			"logs.level.error": "error",
			"env.line": "DSH {dshVersion} · Node {node} · {platform} · data dir {dataDir}",
			"unit.day": "{n}d",
			"unit.hour": "{n}h",
			"unit.minute": "{n}m",
			"unit.second": "{n}s",
			"duration.ltSecond": "under a second",
			"common.unknownError": "Unknown error",
		};

		/* ================================================================ */
		/* stylesheet                                                        */
		/* ================================================================ */

		const CSS = `
.rc-root{display:flex;flex-direction:column;min-width:0;min-height:0;color:var(--dsw-alias-label-primary);font-family:inherit;font-size:13px;line-height:1.5;}
.rc-root *{box-sizing:border-box;}
.rc-root :focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px;}
.rc-pane{display:flex;flex-direction:column;gap:14px;width:100%;max-width:920px;min-width:0;margin:0 auto;padding:2px 0 8px;}
.rc-dot{display:inline-block;flex:none;width:8px;height:8px;border-radius:50%;background:var(--dsw-alias-label-tertiary);}
.rc-dot[data-state="running"]{background:var(--dsw-alias-state-success-primary);}
.rc-dot[data-state="starting"],.rc-dot[data-state="stopping"]{background:var(--dsw-alias-state-warn-primary);}
.rc-dot[data-state="error"]{background:var(--dsw-alias-state-error-primary);}
.rc-stateRow{display:flex;flex:none;align-items:center;gap:8px;min-width:0;}
.rc-stateWord{font-size:13px;font-weight:600;line-height:20px;}
.rc-stateWord[data-state="running"]{color:var(--dsw-alias-state-success-primary);}
.rc-stateWord[data-state="starting"],.rc-stateWord[data-state="stopping"]{color:var(--dsw-alias-state-warn-primary);}
.rc-stateWord[data-state="error"]{color:var(--dsw-alias-state-error-primary);}
.rc-section{min-width:0;padding:12px 14px;border:.6px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-settings-card-fill);}
.rc-sectionHead{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0;}
.rc-sectionTitle{flex:1 1 auto;min-width:0;margin:0;font-size:14px;font-weight:600;line-height:20px;color:var(--dsw-alias-label-primary);}
.rc-sectionMeta{flex:none;font-size:11.5px;line-height:16px;color:var(--dsw-alias-label-tertiary);}
.rc-sectionActions{display:flex;flex:none;align-items:center;gap:6px;}
.rc-sectionDesc{margin:6px 0 0;font-size:12px;line-height:17px;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere;}
.rc-sectionBody{display:flex;flex-direction:column;gap:10px;margin-top:10px;min-width:0;}
.rc-kv{display:flex;flex-direction:column;gap:8px;margin:0;min-width:0;}
.rc-kvRow{display:grid;grid-template-columns:minmax(88px,max-content) minmax(0,1fr);gap:2px 12px;align-items:center;min-height:28px;min-width:0;}
.rc-kvLabel{min-width:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);}
.rc-kvValue{display:flex;flex-wrap:wrap;align-items:center;gap:6px;min-width:0;margin:0;font-size:12.5px;line-height:18px;color:var(--dsw-alias-label-secondary);}
.rc-mono{min-width:0;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;overflow-wrap:anywhere;word-break:break-word;}
.rc-statusError{margin:8px 0 0;padding:8px 10px;border-radius:8px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,transparent);color:var(--dsw-alias-state-error-primary);font-size:12.5px;line-height:18px;overflow-wrap:anywhere;}
.rc-statusErrorCode{display:block;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;line-height:16px;opacity:.8;}
.rc-btnRow{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0;}
.rc-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:7px 14px;border:0;border-radius:10px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;font-weight:600;line-height:18px;white-space:nowrap;cursor:pointer;}
.rc-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);}
.rc-btn:disabled{opacity:.45;cursor:default;}
.rc-btn svg{flex:none;display:block;width:15px;height:15px;}
.rc-btnFilled{background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground);}
.rc-btnFilled:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover);}
.rc-btnDanger{color:var(--dsw-alias-state-error-primary);}
.rc-btnDanger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger);}
.rc-btnSm{padding:4px 10px;border-radius:8px;font-size:12px;font-weight:500;}
.rc-iconBtn{display:grid;flex:none;place-items:center;width:28px;height:28px;padding:0;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;}
.rc-iconBtn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);}
.rc-iconBtn:disabled{opacity:.45;cursor:default;}
.rc-iconBtn svg{display:block;width:16px;height:16px;}
.rc-iconBtnDanger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger);color:var(--dsw-alias-state-error-primary);}
.rc-banner{display:flex;align-items:flex-start;gap:8px;min-width:0;padding:10px 12px;border:1px solid var(--dsw-alias-border-l3);border-radius:10px;background:var(--dsw-alias-fill-l1,var(--dsw-alias-bg-module-platform));font-size:12.5px;line-height:18px;}
.rc-banner[data-kind="error"]{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 30%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,transparent);color:var(--dsw-alias-state-error-primary);}
.rc-banner[data-kind="warn"]{border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 32%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 10%,transparent);color:var(--dsw-alias-state-warn-label,var(--dsw-alias-state-warn-primary));}
.rc-banner[data-kind="ok"]{border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 28%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 10%,transparent);color:var(--dsw-alias-state-success-primary);}
.rc-bannerIcon{flex:none;display:inline-flex;margin-top:1px;}
.rc-bannerIcon svg{display:block;width:15px;height:15px;}
.rc-bannerText{flex:1;min-width:0;overflow-wrap:anywhere;}
.rc-bannerTitle{display:block;font-weight:600;}
.rc-bannerDismiss{flex:none;display:grid;place-items:center;width:20px;height:20px;padding:0;border:0;border-radius:6px;background:transparent;color:inherit;opacity:.75;cursor:pointer;}
.rc-bannerDismiss:hover{opacity:1;background:var(--dsw-alias-interactive-bg-hover);}
.rc-formGrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px;min-width:0;}
.rc-field{display:flex;flex-direction:column;gap:6px;min-width:0;}
.rc-fieldWide{grid-column:1/-1;}
.rc-fieldLabel{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);}
.rc-input,.rc-textarea,.rc-select{width:100%;min-width:0;padding:8px 10px;border:.8px solid color-mix(in srgb,var(--dsw-alias-label-primary) 20%,transparent);border-radius:10px;background:var(--dsw-alias-fill-l1,var(--dsw-alias-bg-module-platform));color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px;}
.rc-input::placeholder,.rc-textarea::placeholder{color:var(--dsw-alias-label-tertiary);}
.rc-input:disabled,.rc-textarea:disabled,.rc-select:disabled{opacity:.55;cursor:default;}
.rc-textarea{min-height:72px;resize:vertical;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;line-height:1.5;}
.rc-select{appearance:auto;cursor:pointer;}
.rc-fieldHint{margin:0;font-size:11.5px;line-height:16px;color:var(--dsw-alias-label-tertiary);}
.rc-toggleRow{display:flex;align-items:center;gap:12px;min-width:0;padding:6px 0;}
.rc-toggleStack{display:flex;flex:1;flex-direction:column;gap:1px;min-width:0;}
.rc-toggleTitle{font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary);}
.rc-toggleSub{font-size:11.5px;line-height:16px;color:var(--dsw-alias-label-tertiary);}
.rc-switch{position:relative;flex:none;width:36px;height:20px;padding:0;border:0;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-label-primary) 18%,transparent);cursor:pointer;transition:background .22s cubic-bezier(.2,.7,.3,1);}
.rc-switch::after{content:"";position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:var(--dsw-alias-switch-thumb);box-shadow:0 1px 2px var(--dsw-alias-bg-mask-2);transition:transform .22s cubic-bezier(.2,.7,.3,1);}
.rc-switch[aria-checked="true"]{background:var(--dsw-alias-state-business-primary);}
.rc-switch[aria-checked="true"]::after{transform:translateX(16px);}
.rc-switch:disabled{opacity:.5;cursor:default;}
.rc-envList{display:flex;flex-direction:column;gap:6px;margin:0;padding:0;min-width:0;list-style:none;}
.rc-envRow{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.4fr) auto;gap:6px;align-items:center;min-width:0;}
.rc-envEmpty{margin:0;font-size:11.5px;line-height:16px;color:var(--dsw-alias-label-tertiary);}
.rc-warnText{margin:0;font-size:11.5px;line-height:16px;color:var(--dsw-alias-state-warn-label,var(--dsw-alias-state-warn-primary));overflow-wrap:anywhere;}
.rc-muted{margin:0;font-size:12px;line-height:17px;color:var(--dsw-alias-label-tertiary);}
.rc-snippets{display:flex;flex-direction:column;gap:10px;margin:0;padding:0;min-width:0;list-style:none;}
.rc-snippet{display:flex;flex-direction:column;gap:6px;min-width:0;padding:10px 12px;border:.6px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-fill-l2,var(--dsw-alias-bg-module-platform));}
.rc-snippetHead{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0;}
.rc-snippetLabel{flex:1 1 auto;min-width:0;font-size:12.5px;font-weight:600;line-height:18px;overflow-wrap:anywhere;}
.rc-snippetLang{flex:none;padding:1px 6px;border-radius:5px;background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,transparent);color:var(--dsw-alias-state-business-primary);font-size:10px;font-weight:600;line-height:15px;}
.rc-codeBlock{margin:0;padding:8px 10px;max-height:180px;overflow:auto;border-radius:8px;background:var(--dsw-alias-bg-skeleton);color:var(--dsw-alias-label-secondary);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere;scrollbar-color:var(--dsw-alias-scrollbar-bg-l2) transparent;}
.rc-probeResult{display:flex;flex-direction:column;gap:8px;min-width:0;padding:10px 12px;border:.6px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-fill-l1,var(--dsw-alias-bg-module-platform));}
.rc-probeResult[data-ok="true"]{border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 35%,transparent);}
.rc-probeResult[data-ok="false"]{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 35%,transparent);}
.rc-probeHead{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:0;min-width:0;font-size:12.5px;font-weight:600;line-height:18px;}
.rc-probeHead[data-ok="true"]{color:var(--dsw-alias-state-success-primary);}
.rc-probeHead[data-ok="false"]{color:var(--dsw-alias-state-error-primary);}
.rc-probeError{margin:0;font-size:12px;line-height:17px;color:var(--dsw-alias-state-error-primary);overflow-wrap:anywhere;}
.rc-tagList{display:flex;flex-wrap:wrap;gap:6px;margin:0;padding:0;min-width:0;list-style:none;}
.rc-tag{padding:1px 6px;border-radius:5px;background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,transparent);color:var(--dsw-alias-state-business-primary);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;line-height:16px;overflow-wrap:anywhere;}
.rc-keyRow{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0;}
.rc-keyValue{flex:1 1 200px;min-width:0;padding:8px 10px;border:.8px solid var(--dsw-alias-border-l3);border-radius:10px;background:var(--dsw-alias-bg-skeleton);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;line-height:18px;overflow-wrap:anywhere;}
.rc-keyState{font-size:12.5px;line-height:18px;color:var(--dsw-alias-label-secondary);}
.rc-keyState[data-set="false"]{color:var(--dsw-alias-label-tertiary);}
.rc-logs{margin:0;padding:0;min-width:0;max-height:260px;overflow:auto;border-radius:8px;list-style:none;scrollbar-color:var(--dsw-alias-scrollbar-bg-l2) transparent;}
.rc-log{display:grid;grid-template-columns:max-content 52px minmax(0,1fr);gap:8px;align-items:baseline;padding:3px 8px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;line-height:16px;color:var(--dsw-alias-label-secondary);}
.rc-log+.rc-log{box-shadow:inset 0 .6px 0 0 var(--dsw-alias-border-l3);}
.rc-logTime{color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;white-space:nowrap;}
.rc-logLevel{font-size:10px;font-weight:600;line-height:15px;color:var(--dsw-alias-label-tertiary);}
.rc-log[data-level="error"]{color:var(--dsw-alias-state-error-primary);}
.rc-log[data-level="error"] .rc-logLevel{color:var(--dsw-alias-state-error-primary);}
.rc-logText{min-width:0;white-space:pre-wrap;overflow-wrap:anywhere;}
.rc-loading{display:flex;flex-direction:column;gap:10px;min-width:0;}
.rc-skelRow{height:64px;border:1px solid var(--dsw-alias-settings-card-stroke);border-radius:12px;background:var(--dsw-alias-bg-skeleton);}
.rc-footerHint{margin:0;font-size:12px;line-height:1.4;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere;}
.rc-envLine{margin:0;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere;}
@media (max-width:560px){
.rc-pane{gap:12px;padding:0 0 4px;}
.rc-section{padding:10px 12px;}
.rc-kvRow{grid-template-columns:minmax(0,1fr);gap:1px;}
.rc-formGrid{grid-template-columns:minmax(0,1fr);}
.rc-envRow{grid-template-columns:minmax(0,1fr) auto;}
.rc-envRow .rc-input:first-child{grid-column:1/-1;}
.rc-log{grid-template-columns:max-content minmax(0,1fr);}
.rc-logLevel{display:none;}
}
`;

		/**
		 * Install the one stylesheet tag this plugin owns and remove it on dispose.
		 *
		 * The tag carries `data-plugin` so a second mount (a re-apply, or a hot
		 * reload) reuses the node instead of duplicating 200 rules.
		 * @returns {() => void} the release function.
		 */
		function mountCss() {
			if (typeof document === "undefined") return () => {};
			let tag = cssTag;
			if (!tag || tag.parentNode === null) {
				tag = typeof document.querySelector === "function" ? document.querySelector('style[data-plugin="' + PACKAGE_ID + '"]') : null;
			}
			if (!tag) {
				tag = document.createElement("style");
				tag.dataset.plugin = PACKAGE_ID;
				tag.dataset.pluginCss = PACKAGE_ID + "/client.css";
				tag.textContent = CSS;
				document.head.appendChild(tag);
			}
			cssTag = tag;
			return () => {
				if (tag && tag.parentNode) tag.parentNode.removeChild(tag);
				if (cssTag === tag) cssTag = null;
			};
		}

		/* ================================================================ */
		/* glyphs                                                            */
		/* ================================================================ */

		/**
		 * Build an inline stroke icon.
		 * @param {{size?: number, strokeWidth?: number}} [props] - icon options.
		 * @param {...any} children - SVG children.
		 * @returns {any} the svg element.
		 */
		function svg(props) {
			const options = props || {};
			const size = options.size || 16;
			const children = Array.prototype.slice.call(arguments, 1);
			return h("svg", {
				width: size,
				height: size,
				viewBox: "0 0 24 24",
				fill: "none",
				stroke: "currentColor",
				strokeWidth: options.strokeWidth || 1.7,
				strokeLinecap: "round",
				strokeLinejoin: "round",
				"aria-hidden": "true",
				focusable: "false",
			}, ...children);
		}

		function PlayGlyph(props) {
			return svg({ size: props && props.size }, h("path", { d: "M7 4.8 19 12 7 19.2Z" }));
		}

		function StopGlyph(props) {
			return svg({ size: props && props.size }, h("rect", { x: 6, y: 6, width: 12, height: 12, rx: 2.2 }));
		}

		function RestartGlyph(props) {
			return svg({ size: props && props.size, strokeWidth: 1.6 },
				h("path", { d: "M20.5 12a8.5 8.5 0 1 1-2.9-6.4" }),
				h("path", { d: "M20.5 4.6v4.2h-4.2" }));
		}

		function RefreshGlyph(props) {
			return svg({ size: props && props.size, strokeWidth: 1.6 },
				h("path", { d: "M21 12a9 9 0 0 1-15.5 6.2L3 16" }),
				h("path", { d: "M3 12a9 9 0 0 1 15.5-6.2L21 8" }),
				h("path", { d: "M21 3v5h-5M3 21v-5h5" }));
		}

		function CopyGlyph(props) {
			return svg({ size: props && props.size, strokeWidth: 1.6 },
				h("rect", { x: 9, y: 9, width: 11, height: 11, rx: 2.4 }),
				h("path", { d: "M15 5.6a2 2 0 0 0-2-1.6H6a2 2 0 0 0-2 2v7a2 2 0 0 0 1.6 2" }));
		}

		function CheckGlyph(props) {
			return svg({ size: props && props.size, strokeWidth: 2 }, h("path", { d: "M20 6 9 17l-5-5" }));
		}

		function PlusGlyph(props) {
			return svg({ size: props && props.size }, h("path", { d: "M12 5v14M5 12h14" }));
		}

		function TrashGlyph(props) {
			return svg({ size: props && props.size, strokeWidth: 1.6 },
				h("path", { d: "M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6" }),
				h("path", { d: "M10 11v5M14 11v5" }));
		}

		function BoltGlyph(props) {
			return svg({ size: props && props.size, strokeWidth: 1.6 },
				h("path", { d: "M13.5 2.5 4.5 13.5h6l-1 8 9-11h-6Z" }));
		}

		function AlertGlyph(props) {
			return svg({ size: props && props.size, strokeWidth: 1.6 },
				h("path", { d: "M12 3.5 21 19H3Z" }),
				h("path", { d: "M12 9.5v4.2M12 16.6v.2" }));
		}

		/* ================================================================ */
		/* primitive controls                                                */
		/* ================================================================ */

		/**
		 * A saturated lifecycle dot. Purely decorative: every place that renders it
		 * also renders the state word, so screen readers get the word, not a dot.
		 * @param {{state?: string}} [props] - gateway state.
		 * @returns {any} the dot element.
		 */
		function StatusDot(props) {
			const state = props && props.state ? props.state : "unknown";
			return h("span", { className: "rc-dot", "data-state": state, "aria-hidden": "true" });
		}

		/**
		 * A labelled text input.
		 * @param {any} props - id, label, value, onChange, hint, placeholder, type, min, max, step, disabled.
		 * @returns {any} the field element.
		 */
		function TextField(props) {
			const id = props.id;
			const hintId = id ? id + "-hint" : undefined;
			return h("div", { className: props.wide ? "rc-field rc-fieldWide" : "rc-field" },
				props.label ? h("label", { className: "rc-fieldLabel", htmlFor: id }, props.label) : null,
				h("input", {
					id,
					className: "rc-input",
					"data-testid": props.testId,
					type: props.type || "text",
					value: props.value === undefined || props.value === null ? "" : props.value,
					placeholder: props.placeholder === undefined ? "" : props.placeholder,
					"aria-label": props.ariaLabel || (props.label ? undefined : props.placeholder),
					"aria-describedby": props.hint ? hintId : undefined,
					autoComplete: props.autoComplete || "off",
					inputMode: props.inputMode,
					min: props.min,
					max: props.max,
					step: props.step,
					spellCheck: false,
					disabled: props.disabled,
					onChange: (event) => props.onChange(event.target.value),
				}),
				props.hint ? h("p", { id: hintId, className: "rc-fieldHint" }, props.hint) : null);
		}

		/**
		 * A labelled multi-line input.
		 * @param {any} props - id, label, value, onChange, hint, rows, disabled.
		 * @returns {any} the field element.
		 */
		function TextAreaField(props) {
			const id = props.id;
			const hintId = id ? id + "-hint" : undefined;
			return h("div", { className: props.wide ? "rc-field rc-fieldWide" : "rc-field" },
				props.label ? h("label", { className: "rc-fieldLabel", htmlFor: id }, props.label) : null,
				h("textarea", {
					id,
					className: "rc-textarea",
					"data-testid": props.testId,
					value: props.value === undefined || props.value === null ? "" : props.value,
					placeholder: props.placeholder === undefined ? "" : props.placeholder,
					"aria-describedby": props.hint ? hintId : undefined,
					rows: props.rows || 3,
					spellCheck: false,
					disabled: props.disabled,
					onChange: (event) => props.onChange(event.target.value),
				}),
				props.hint ? h("p", { id: hintId, className: "rc-fieldHint" }, props.hint) : null);
		}

		/**
		 * A labelled native select. A native control keeps the platform menu, its
		 * keyboard behaviour and its mobile picker, which a custom listbox would
		 * have to re-earn.
		 * @param {any} props - id, label, value, options [{value,label}], onChange, disabled.
		 * @returns {any} the field element.
		 */
		function SelectField(props) {
			const id = props.id;
			const hintId = id ? id + "-hint" : undefined;
			return h("div", { className: props.wide ? "rc-field rc-fieldWide" : "rc-field" },
				props.label ? h("label", { className: "rc-fieldLabel", htmlFor: id }, props.label) : null,
				h("select", {
					id,
					className: "rc-select",
					"data-testid": props.testId,
					"aria-describedby": props.hint ? hintId : undefined,
					value: props.value,
					disabled: props.disabled,
					onChange: (event) => props.onChange(event.target.value),
				}, (props.options || []).map((option) => h("option", { key: option.value, value: option.value }, option.label))),
				props.hint ? h("p", { id: hintId, className: "rc-fieldHint" }, props.hint) : null);
		}

		/**
		 * A switch built on a real button, so it is focusable, keyboard-operable
		 * and announced as a switch instead of a checkbox with a fake label.
		 * @param {any} props - label, checked, onChange, disabled, testId, describedBy.
		 * @returns {any} the switch element.
		 */
		function Switch(props) {
			return h("button", {
				type: "button",
				role: "switch",
				className: "rc-switch",
				"data-testid": props.testId,
				"aria-checked": props.checked === true ? "true" : "false",
				"aria-label": props.label,
				"aria-describedby": props.describedBy,
				disabled: props.disabled,
				onClick: () => props.onChange(!props.checked),
			});
		}

		/**
		 * A labelled switch row: visible title and explanation, switch on the right.
		 * @param {any} props - id, title, hint, checked, onChange, disabled, testId.
		 * @returns {any} the row element.
		 */
		function SwitchRow(props) {
			const hintId = props.id ? props.id + "-hint" : undefined;
			return h("div", { className: "rc-toggleRow" },
				h("span", { className: "rc-toggleStack" },
					h("span", { className: "rc-toggleTitle" }, props.title),
					props.hint ? h("span", { id: hintId, className: "rc-toggleSub" }, props.hint) : null),
				h(Switch, {
					label: props.title,
					describedBy: props.hint ? hintId : undefined,
					checked: props.checked,
					disabled: props.disabled,
					testId: props.testId,
					onChange: props.onChange,
				}));
		}

		/**
		 * A section card with an accessible heading.
		 * @param {any} props - title, description, actions, meta, testId, children.
		 * @returns {any} the section element.
		 */
		function Section(props) {
			const titleRef = useRef(null);
			if (titleRef.current === null) {
				sectionSeq += 1;
				titleRef.current = "rc-section-" + sectionSeq;
			}
			const actions = Array.isArray(props.actions) ? props.actions.filter(Boolean) : [];
			return h("section", {
				className: "rc-section",
				"aria-labelledby": titleRef.current,
				"data-testid": props.testId,
			},
			h("div", { className: "rc-sectionHead" },
				// h2: the plugin manager owns the page's h1, so the cards sit one
				// level below it and a screen-reader outline matches the layout.
				h("h2", { className: "rc-sectionTitle", id: titleRef.current }, props.title),
				props.meta ? h("span", { className: "rc-sectionMeta" }, props.meta) : null,
				props.head ? props.head : null,
				actions.length > 0 ? h("div", { className: "rc-sectionActions" }, ...actions) : null),
			props.description ? h("p", { className: "rc-sectionDesc" }, props.description) : null,
			h("div", { className: "rc-sectionBody" }, props.children));
		}

		/**
		 * A one-line advisory. `kind` drives both the colour and the ARIA role:
		 * errors interrupt, everything else is a polite status.
		 *
		 * `focusable` turns this into an error-summary region: a mutation result
		 * must not be announced from a banner the person has already scrolled past,
		 * and focusing a `role="status"`/`role="alert"` node is what scrolls it into
		 * view without a second copy of the message.
		 * @param {any} props - kind, text, title, onDismiss, testId, focusable.
		 * @returns {any} the banner element.
		 */
		function Banner(props) {
			const kind = props.kind || "error";
			const focusable = props.focusable === true;
			const nodeRef = useRef(null);
			const text = props.text;
			useEffect(() => {
				if (!focusable) return;
				const node = nodeRef.current;
				if (node && typeof node.focus === "function") node.focus();
			}, [focusable, text]);
			return h("div", {
				ref: focusable ? nodeRef : undefined,
				tabIndex: focusable ? -1 : undefined,
				className: "rc-banner",
				"data-kind": kind,
				"data-testid": props.testId,
				role: kind === "error" ? "alert" : "status",
			},
			kind === "ok" ? null : h("span", { className: "rc-bannerIcon" }, h(AlertGlyph, { size: 15 })),
			h("span", { className: "rc-bannerText" },
				props.title ? h("span", { className: "rc-bannerTitle" }, props.title) : null,
				props.text),
			props.onDismiss
				? h("button", {
					type: "button",
					className: "rc-bannerDismiss",
					"aria-label": t("notice.dismiss"),
					onClick: props.onDismiss,
				}, h("span", { "aria-hidden": "true" }, "×"))
				: null);
		}

		/* ================================================================ */
		/* data helpers                                                      */
		/* ================================================================ */

		function hasOwn(object, key) {
			return object !== null && object !== undefined && Object.prototype.hasOwnProperty.call(object, key);
		}

		function isAbortError(failure) {
			return Boolean(failure && (failure.name === "AbortError" || failure.code === 20));
		}

		function isDocumentHidden() {
			return typeof document !== "undefined" && document.visibilityState === "hidden";
		}

		/**
		 * One JSON call to the Host API.
		 *
		 * A failure envelope `{ ok: false, code, error }` is turned into a thrown
		 * Error carrying both tokens, because the panel treats them as displayable
		 * text rather than as a transport detail.
		 * @param {string} path - path below API_BASE.
		 * @param {{ method?: string, body?: any, signal?: AbortSignal }} [options] - request options.
		 * @returns {Promise<any>} the parsed answer.
		 */
		async function apiFetch(path, options) {
			const opts = options || {};
			const request = {
				method: opts.method || "GET",
				headers: { Accept: "application/json" },
				signal: opts.signal,
			};
			if (opts.body !== undefined) {
				request.headers["Content-Type"] = "application/json";
				request.body = JSON.stringify(opts.body);
			}
			const response = await fetch(API_BASE + path, request);
			let payload = null;
			try {
				payload = await response.json();
			} catch {
				/* a non-JSON body is reported through the status code */
			}
			if (!response.ok || (payload && payload.ok === false)) {
				const message = (payload && (payload.error || payload.code)) || "HTTP " + response.status;
				const failure = new Error(String(message));
				failure.status = response.status;
				failure.code = payload && payload.code;
				throw failure;
			}
			return payload;
		}

		/**
		 * Render a thrown failure as text.
		 * @param {any} failure - thrown error.
		 * @returns {string} a displayable message.
		 */
		function errorMessage(failure) {
			if (!failure) return t("common.unknownError");
			if (typeof failure.message === "string" && failure.message !== "") return failure.message;
			if (typeof failure.code === "string" && failure.code !== "") return failure.code;
			return t("common.unknownError");
		}

		/**
		 * Write text to the clipboard without touching the DOM.
		 *
		 * There is deliberately no `execCommand` fallback: it needs a scratch
		 * textarea appended to the document, and this module only ever writes
		 * inside its own subtree. A failure is reported instead.
		 * @param {string} text - text to copy.
		 * @returns {Promise<boolean>} whether the copy succeeded.
		 */
		function writeClipboard(text) {
			const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : null;
			if (!clipboard || typeof clipboard.writeText !== "function") return Promise.resolve(false);
			try {
				return Promise.resolve(clipboard.writeText(text)).then(() => true).catch(() => false);
			} catch {
				return Promise.resolve(false);
			}
		}

		/** @returns {any} the `gateway` half of a state envelope, or null. */
		function gatewayOf(payload) {
			return payload && payload.gateway && typeof payload.gateway === "object" ? payload.gateway : null;
		}

		/** @returns {any} the `settings` half of a state envelope, or null. */
		function settingsOf(payload) {
			return payload && payload.settings && typeof payload.settings === "object" ? payload.settings : null;
		}

		/** @returns {any} the `meta` half of a state envelope, or null. */
		function metaOf(payload) {
			return payload && payload.meta && typeof payload.meta === "object" ? payload.meta : null;
		}

		/** @returns {object[]} the log entries, oldest first, as the Host sends them. */
		function logsOf(payload) {
			const logs = payload && Array.isArray(payload.logs) ? payload.logs : [];
			return logs.filter((entry) => entry && typeof entry === "object");
		}

		/** @returns {object[]} the same entries newest first, which is how they read. */
		function logsNewestFirst(logs) {
			return Array.isArray(logs) ? logs.slice().reverse() : [];
		}

		/**
		 * Normalise one gateway state token.
		 * @param {any} gateway - the `gateway` block.
		 * @returns {string} one of stopped/starting/running/stopping/error, or "unknown".
		 */
		function stateOf(gateway) {
			const raw = gateway && typeof gateway.state === "string" ? gateway.state : "";
			return hasOwn(STATE_KEYS, raw) ? raw : "unknown";
		}

		/**
		 * Translate one gateway state.
		 * @param {string} state - normalised state token.
		 * @returns {string} the visible state word.
		 */
		function stateWord(state) {
			return t(hasOwn(STATE_KEYS, state) ? STATE_KEYS[state] : "state.unknown");
		}

		/**
		 * Decide which lifecycle actions a state allows.
		 *
		 * `error` deliberately keeps Start and Restart enabled: both are ways out
		 * of a failed gateway, and hiding them would leave Stop as the only door.
		 * @param {string} state - normalised state token.
		 * @returns {{start: boolean, stop: boolean, restart: boolean}} the gates.
		 */
		function allowedActions(state) {
			return {
				start: state === "stopped" || state === "error",
				stop: state === "running" || state === "starting",
				restart: state === "running" || state === "error",
			};
		}

		/**
		 * Whether a bind address stays on the machine.
		 *
		 * Mirrors the Host rule: loopback is the 127.0.0.0/8 block, `::1` and
		 * `localhost`. Anything else — including `0.0.0.0` and a hostname bound to
		 * a public interface — leaves the machine.
		 * @param {string} host - bind address from the settings document.
		 * @returns {boolean} whether the address is loopback.
		 */
		function isLoopbackHost(host) {
			const value = typeof host === "string" ? host.trim().toLowerCase() : "";
			if (value === "" || value === "localhost") return true;
			if (value === "::1" || value === "[::1]" || value === "0:0:0:0:0:0:0:1") return true;
			const quad = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(value);
			if (quad) return quad[1] === "127";
			return false;
		}

		/**
		 * Describe the endpoint's exposure.
		 *
		 * The banner question is "what will answer on the wire", so the bound host
		 * wins while a gateway is up; when it is down the configured host is the
		 * best prediction of the next start.
		 * @param {any} gateway - the `gateway` block.
		 * @param {any} settings - the settings document.
		 * @returns {{address: string, keySet: boolean, allowed: boolean, exposed: boolean}} exposure.
		 */
		function exposureOf(gateway, settings) {
			const boundHost = gateway && typeof gateway.host === "string" && gateway.host !== "" ? gateway.host : null;
			const host = boundHost !== null ? boundHost : (settings && typeof settings.host === "string" ? settings.host : "");
			const keySet = gateway && typeof gateway.keySet === "boolean" ? gateway.keySet : false;
			const allowed = Boolean(settings && settings.allowInsecureRemote === true);
			// Port 0 means "not bound yet" (the Host resolves a free port on start),
			// so it is dropped instead of rendered as a meaningless ":0".
			const rawPort = gateway && gateway.port !== undefined && gateway.port !== null
				? gateway.port
				: (settings && settings.port !== undefined && settings.port !== null ? settings.port : "");
			const port = rawPort === "" || rawPort === 0 || rawPort === "0" ? "" : String(rawPort);
			const address = host === "" ? "" : (host.indexOf(":") >= 0 && host.indexOf("[") !== 0 ? "[" + host + "]" : host) + (port === "" ? "" : ":" + port);
			return { address, keySet, allowed, exposed: host !== "" && !isLoopbackHost(host) && !keySet };
		}

		/**
		 * Render `host:port` for display.
		 * @param {any} gateway - the `gateway` block.
		 * @returns {string} the address, or "" when unknown.
		 */
		function addressOf(gateway) {
			if (!gateway) return "";
			const host = typeof gateway.host === "string" ? gateway.host : "";
			const port = gateway.port === undefined || gateway.port === null ? "" : String(gateway.port);
			const bracket = host.indexOf(":") >= 0 && host.indexOf("[") !== 0 ? "[" + host + "]" : host;
			if (host === "") return port;
			return port === "" ? bracket : bracket + ":" + port;
		}

		/**
		 * Format an uptime as at most two units.
		 *
		 * Two units is enough to tell "3 分 12 秒" from "3 小时 4 分"; the full
		 * stack would reflow the status card every second for no added meaning.
		 * @param {number} ms - milliseconds.
		 * @returns {string} the visible duration.
		 */
		function formatDuration(ms) {
			const value = typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0;
			if (value < 1000) return t("duration.ltSecond");
			const total = Math.floor(value / 1000);
			const days = Math.floor(total / 86400);
			const hours = Math.floor((total % 86400) / 3600);
			const minutes = Math.floor((total % 3600) / 60);
			const seconds = total % 60;
			const parts = [];
			if (days > 0) parts.push(t("unit.day", { n: days }));
			if (hours > 0) parts.push(t("unit.hour", { n: hours }));
			if (minutes > 0) parts.push(t("unit.minute", { n: minutes }));
			if (seconds > 0) parts.push(t("unit.second", { n: seconds }));
			const shown = parts.slice(0, 2);
			return shown.length === 0 ? t("duration.ltSecond") : shown.join(" ");
		}

		/**
		 * Format an epoch timestamp as a wall-clock time.
		 *
		 * Deliberately not `toLocaleTimeString`: log rows line up only when every
		 * entry has the same width, and the Host's own logs are monospace.
		 * @param {number} at - milliseconds since epoch.
		 * @returns {string} "HH:MM:SS", or "" for an unusable input.
		 */
		function formatClock(at) {
			if (typeof at !== "number" || !Number.isFinite(at)) return "";
			const date = new Date(at);
			const time = date.getTime();
			if (Number.isNaN(time)) return "";
			const pad = (part) => (part < 10 ? "0" + part : String(part));
			return pad(date.getHours()) + ":" + pad(date.getMinutes()) + ":" + pad(date.getSeconds());
		}

		/**
		 * Render the supergateway build the Host resolved.
		 * @param {any} supergateway - `{ version, source }`.
		 * @returns {string} the visible label.
		 */
		function gatewayLibLabel(supergateway) {
			if (!supergateway || typeof supergateway !== "object") return "";
			const version = typeof supergateway.version === "string" ? supergateway.version : "";
			const source = supergateway.source === "module" ? t("status.source.module") : t("status.source.unknown");
			return version === "" ? source : version + " · " + source;
		}

		/* arg/env form helpers */

		/**
		 * Render an argument array as the textarea's text.
		 * @param {any} args - the settings `args`.
		 * @returns {string} one argument per line.
		 */
		function argsToText(args) {
			return Array.isArray(args) ? args.map((value) => String(value)).join("\n") : "";
		}

		/**
		 * Read the textarea's text back into an argument array.
		 *
		 * Lines are kept verbatim — an argument may legitimately contain spaces —
		 * and only whitespace-only lines are dropped, because a trailing empty line
		 * at the end of a textarea is invisible and never intended as an argument.
		 * @param {any} text - textarea value.
		 * @returns {string[]} the arguments.
		 */
		function textToArgs(text) {
			if (typeof text !== "string" || text === "") return [];
			const out = [];
			for (const line of text.split("\n")) {
				if (line.trim() === "") continue;
				out.push(line.replace(/\r$/u, ""));
			}
			return out;
		}

		/**
		 * Build editable rows from a settings `env` object.
		 * @param {any} env - the settings `env`.
		 * @returns {{id: string, key: string, value: string}[]} the rows.
		 */
		function envToRows(env) {
			const out = [];
			if (!env || typeof env !== "object") return out;
			for (const key of Object.keys(env)) {
				envSeq += 1;
				out.push({ id: "env-" + envSeq, key: key, value: env[key] === undefined || env[key] === null ? "" : String(env[key]) });
			}
			return out;
		}

		/**
		 * Build a settings `env` object from editable rows.
		 *
		 * Rows with an empty name are placeholders the user never filled in and are
		 * dropped. A name the contract forbids is *kept*: dropping it would make the
		 * save look successful while silently losing the variable, whereas sending
		 * it lets the Host answer `invalid-field` and the panel show that message.
		 * @param {any} rows - the editable rows.
		 * @returns {Record<string, string>} the environment object.
		 */
		function rowsToEnv(rows) {
			const out = {};
			for (const row of Array.isArray(rows) ? rows : []) {
				if (!row || typeof row !== "object") continue;
				const key = typeof row.key === "string" ? row.key.trim() : "";
				if (key === "") continue;
				out[key] = typeof row.value === "string" ? row.value : "";
			}
			return out;
		}

		/**
		 * List the variable names the contract rejects (`=`, NUL, or empty).
		 * @param {any} rows - the editable rows.
		 * @returns {string[]} the offending names.
		 */
		function invalidEnvKeys(rows) {
			const bad = [];
			for (const row of Array.isArray(rows) ? rows : []) {
				if (!row || typeof row !== "object") continue;
				const key = typeof row.key === "string" ? row.key.trim() : "";
				if (key === "" || /^[^=\0]+$/u.test(key)) continue;
				bad.push(key);
			}
			return bad;
		}

		/**
		 * Convert a numeric input's text into a JSON number, keeping raw text when
		 * it is not a finite number so the Host answers `invalid-field` instead of
		 * the panel silently substituting a value the user never typed.
		 * @param {any} value - input value.
		 * @returns {number|string} the number, or the raw text.
		 */
		function numberOrRaw(value) {
			if (typeof value === "number") return value;
			const text = value === undefined || value === null ? "" : String(value).trim();
			if (text === "") return "";
			const parsed = Number(text);
			return Number.isFinite(parsed) ? parsed : text;
		}

		function textOrEmpty(value) {
			return value === undefined || value === null ? "" : String(value);
		}

		/**
		 * Build the form draft from a settings document.
		 *
		 * Numbers become strings because they live in text inputs; booleans keep
		 * their meaning with the contract's own defaults (stateful on, autostart
		 * off) so a partially written settings file still renders a sane form.
		 * @param {any} settings - the settings document.
		 * @returns {any} the draft.
		 */
		function formFromSettings(settings) {
			const doc = settings && typeof settings === "object" ? settings : {};
			return {
				serverName: textOrEmpty(doc.serverName),
				command: textOrEmpty(doc.command),
				argsText: argsToText(doc.args),
				cwd: textOrEmpty(doc.cwd),
				envRows: envToRows(doc.env),
				host: textOrEmpty(doc.host),
				port: textOrEmpty(doc.port),
				serverPath: textOrEmpty(doc.serverPath),
				stateful: doc.stateful !== false,
				sessionTimeout: textOrEmpty(doc.sessionTimeout),
				healthEndpoint: textOrEmpty(doc.healthEndpoint),
				logLevel: LOG_LEVELS.indexOf(doc.logLevel) >= 0 ? doc.logLevel : "info",
				logLimit: textOrEmpty(doc.logLimit),
				cuaConsent: CUA_CONSENT_MODES.indexOf(doc.cuaConsent) >= 0 ? doc.cuaConsent : "allow",
				autostart: doc.autostart === true,
				allowInsecureRemote: doc.allowInsecureRemote === true,
			};
		}

		/**
		 * Build the `PUT /settings` body from the form draft.
		 *
		 * The whole document is sent, not a diff: the form is the user's statement
		 * of the desired state, and a diff would make two panels editing the same
		 * field race in a way nobody could reason about.
		 * @param {any} draft - the form draft.
		 * @returns {any} the partial settings document to persist.
		 */
		function settingsPatchFromForm(draft) {
			const form = draft && typeof draft === "object" ? draft : {};
			return {
				serverName: textOrEmpty(form.serverName),
				command: textOrEmpty(form.command),
				args: textToArgs(form.argsText),
				cwd: textOrEmpty(form.cwd),
				env: rowsToEnv(form.envRows),
				host: textOrEmpty(form.host),
				port: numberOrRaw(form.port),
				serverPath: textOrEmpty(form.serverPath),
				stateful: form.stateful === true,
				sessionTimeout: numberOrRaw(form.sessionTimeout),
				healthEndpoint: textOrEmpty(form.healthEndpoint),
				logLevel: LOG_LEVELS.indexOf(form.logLevel) >= 0 ? form.logLevel : "info",
				logLimit: numberOrRaw(form.logLimit),
				cuaConsent: CUA_CONSENT_MODES.indexOf(form.cuaConsent) >= 0 ? form.cuaConsent : "allow",
				autostart: form.autostart === true,
				allowInsecureRemote: form.allowInsecureRemote === true,
			};
		}

		/**
		 * Serialise one client snippet for the monospace block.
		 * @param {any} config - the entry's `config` (object for JSON, string for TOML).
		 * @returns {string} the text to render and copy.
		 */
		function snippetText(config) {
			if (typeof config === "string") return config;
			if (config === undefined || config === null) return "";
			try {
				return JSON.stringify(config, null, 2);
			} catch {
				return "";
			}
		}

		/**
		 * Normalise `GET /clients` for the panel.
		 *
		 * The order is fixed (claude-code, codex, generic) because the contract
		 * names exactly those three and a stable order is what makes the block
		 * scannable across reloads.
		 * @param {any} payload - the `/clients` answer.
		 * @returns {{id: string, label: string, language: string, text: string}[]} snippets.
		 */
		function clientsOf(payload) {
			const list = payload && Array.isArray(payload.clients) ? payload.clients : [];
			const rank = { "claude-code": 0, codex: 1, generic: 2 };
			const entries = [];
			for (const raw of list) {
				if (!raw || typeof raw !== "object") continue;
				const id = typeof raw.id === "string" ? raw.id : "";
				const label = typeof raw.label === "string" && raw.label !== "" ? raw.label : (id === "" ? t("clients.unnamed") : id);
				entries.push({
					id,
					label,
					language: typeof raw.language === "string" ? raw.language : "json",
					text: snippetText(raw.config),
					order: hasOwn(rank, id) ? rank[id] : 99,
				});
			}
			entries.sort((left, right) => left.order - right.order);
			return entries.map((entry) => ({ id: entry.id, label: entry.label, language: entry.language, text: entry.text }));
		}

		/**
		 * Fingerprint what a page-level success message is talking about.
		 *
		 * Only the state word and the endpoint are folded in, on purpose: a mutation
		 * that merely re-reads the state (key, logs) changes neither, so its
		 * confirmation survives that re-read, while a start whose gateway then fails
		 * changes both and retires the now-false "Gateway started.".
		 * @param {any} payload - `GET /state` answer, or null.
		 * @returns {string} the fingerprint, or "" before the first answer.
		 */
		function stateSignatureOf(payload) {
			const gateway = gatewayOf(payload);
			if (!gateway) return "";
			return stateOf(gateway) + "|" + (typeof gateway.url === "string" ? gateway.url : "");
		}

		/**
		 * Fingerprint every input a client snippet is built from.
		 *
		 * A snippet carries the live endpoint and the current API key, so it goes
		 * stale when the URL, the bind address, the server name or path, or the key
		 * changes. The key is counted rather than read: this file must never touch the
		 * secret, and `keyHint` alone would not notice a regenerated key that happens
		 * to end in the same four characters.
		 * @param {any} payload - `GET /state` answer, or null.
		 * @param {number} keyEpoch - counter bumped on every key mutation.
		 * @returns {string} the fingerprint, or "" before the first answer.
		 */
		function clientsSignatureOf(payload, keyEpoch) {
			const gateway = gatewayOf(payload);
			if (!gateway) return "";
			const settings = settingsOf(payload);
			return JSON.stringify([
				typeof gateway.url === "string" ? gateway.url : "",
				stateOf(gateway),
				gateway.keySet === true,
				typeof gateway.keyHint === "string" ? gateway.keyHint : "",
				typeof settings.serverName === "string" ? settings.serverName : "",
				typeof settings.serverPath === "string" ? settings.serverPath : "",
				typeof settings.host === "string" ? settings.host : "",
				typeof settings.port === "number" ? settings.port : null,
				typeof keyEpoch === "number" && Number.isFinite(keyEpoch) ? keyEpoch : 0,
			]);
		}

		/**
		 * Retire a success message whose subject has moved on.
		 *
		 * Errors are never pruned — a failure that disappears by itself is a failure
		 * nobody read. Only `ok` notices carry a signature, and a notice without one
		 * (a settings result, which lives in its own card) is left untouched.
		 * @param {any} notice - the current notice, or null.
		 * @param {string} live - fingerprint of the state on screen.
		 * @returns {any} the notice to keep, or null to clear it.
		 */
		function prunedNotice(notice, live) {
			if (!notice || typeof notice !== "object") return null;
			if (notice.kind !== "ok") return notice;
			if (typeof notice.signature !== "string") return notice;
			return notice.signature === live ? notice : null;
		}

		/**
		 * Normalise `POST /probe` for the panel.
		 * @param {any} payload - the `/probe` answer.
		 * @returns {{ok: boolean, latencyMs: number|null, tools: string[], protocolVersion: string, error: string}} the probe.
		 */
		function probeResultOf(payload) {
			const probe = payload && payload.probe && typeof payload.probe === "object" ? payload.probe : null;
			if (!probe) return { ok: false, latencyMs: null, tools: [], protocolVersion: "", error: "" };
			return {
				ok: probe.ok === true,
				latencyMs: typeof probe.latencyMs === "number" && Number.isFinite(probe.latencyMs) ? probe.latencyMs : null,
				tools: Array.isArray(probe.tools) ? probe.tools.filter((name) => typeof name === "string") : [],
				protocolVersion: typeof probe.protocolVersion === "string" ? probe.protocolVersion : "",
				error: typeof probe.error === "string" ? probe.error : "",
			};
		}

		/* ================================================================ */
		/* polling hook                                                      */
		/* ================================================================ */

		/**
		 * Read `GET /state` on mount and every POLL_MS while this hook is mounted.
		 *
		 * The poll belongs to the mounted component, never to `apply`: a plugin that
		 * polls globally keeps hitting the Host for a panel nobody opened, and the
		 * Host is doing real work (a supergateway child process) behind that route.
		 * @returns {{status: string, data: any, error: string|null, reload: Function, apply: Function}} the live state.
		 */
		function useCuaState() {
			const [snapshot, setSnapshot] = useState(() => (
				stateCache
					? { status: "ready", data: stateCache, error: null }
					: { status: "loading", data: null, error: null }
			));
			const mountedRef = useRef(true);
			const requestRef = useRef(null);
			const apply = useCallback((payload) => {
				if (!mountedRef.current) return false;
				if (!payload || typeof payload !== "object" || !gatewayOf(payload)) return false;
				// A mutation answer is newer than any poll already in flight: drop that
				// poll so a pre-mutation snapshot cannot overwrite the fresh state.
				if (requestRef.current) requestRef.current.abort();
				stateCache = payload;
				setSnapshot({ status: "ready", data: payload, error: null });
				return true;
			}, []);
			const load = useCallback((options) => {
				const quiet = Boolean(options && options.quiet);
				if (!mountedRef.current) return Promise.resolve();
				if (requestRef.current) requestRef.current.abort();
				const controller = typeof AbortController === "function" ? new AbortController() : null;
				requestRef.current = controller;
				if (controller) liveRequests.add(controller);
				if (!quiet) {
					setSnapshot((previous) => ({ ...previous, status: previous.data ? "refreshing" : "loading", error: null }));
				}
				return apiFetch(ROUTES.state, { signal: controller ? controller.signal : undefined })
					.then((payload) => {
						if (!mountedRef.current) return;
						if (controller && controller.signal.aborted) return;
						if (!gatewayOf(payload)) return;
						stateCache = payload;
						setSnapshot({ status: "ready", data: payload, error: null });
					})
					.catch((failure) => {
						if (!mountedRef.current || isAbortError(failure)) return;
						setSnapshot((previous) => ({
							status: previous.data ? "ready" : "error",
							data: previous.data,
							error: errorMessage(failure),
						}));
					})
					.finally(() => {
						if (controller) liveRequests.delete(controller);
						if (requestRef.current === controller) requestRef.current = null;
					});
			}, []);
			useEffect(() => {
				mountedRef.current = true;
				void load();
				const timer = setInterval(() => {
					if (isDocumentHidden()) return;
					void load({ quiet: true });
				}, POLL_MS);
				timers.add(timer);
				const doc = typeof document !== "undefined" ? document : null;
				const onVisibility = () => {
					if (!isDocumentHidden()) void load({ quiet: true });
				};
				if (doc && typeof doc.addEventListener === "function") doc.addEventListener("visibilitychange", onVisibility);
				return () => {
					mountedRef.current = false;
					clearTimer(timer);
					if (doc && typeof doc.removeEventListener === "function") doc.removeEventListener("visibilitychange", onVisibility);
					if (requestRef.current) requestRef.current.abort();
				};
			}, [load]);
			return { status: snapshot.status, data: snapshot.data, error: snapshot.error, reload: load, apply };
		}

		/* ================================================================ */
		/* copy control                                                      */
		/* ================================================================ */

		/**
		 * A button that copies its text and reports the outcome in place.
		 * @param {any} props - text, label, testId, disabled.
		 * @returns {any} the button element.
		 */
		function CopyButton(props) {
			const [state, setState] = useState("idle");
			const timerRef = useRef(0);
			useEffect(() => () => {
				if (timerRef.current) clearTimer(timerRef.current);
			}, []);
			const onClick = () => {
				const text = typeof props.text === "string" ? props.text : "";
				if (text === "") return;
				void writeClipboard(text).then((copied) => {
					setState(copied ? "done" : "failed");
					if (timerRef.current) clearTimer(timerRef.current);
					timerRef.current = later(() => {
						timerRef.current = 0;
						setState("idle");
					}, COPY_FEEDBACK_MS);
				});
			};
			const key = state === "done" ? "copy.copied" : (state === "failed" ? "copy.failed" : "copy.action");
			return h("button", {
				type: "button",
				className: "rc-btn rc-btnSm",
				"data-testid": props.testId,
				"data-state": state,
				disabled: props.disabled || props.text === "",
				"aria-label": t("copy.ariaLabel", { label: props.label || t("copy.action") }),
				onClick,
			},
			state === "done" ? h(CheckGlyph, { size: 14 }) : h(CopyGlyph, { size: 14 }),
			h("span", { "aria-live": "polite" }, t(key)));
		}

		/* ================================================================ */
		/* status card                                                       */
		/* ================================================================ */

		/**
		 * The status card: state, address, endpoint, uptime, library, error.
		 * @param {{gateway: any, meta: any}} props - the state halves it reads from.
		 * @returns {any} the card element.
		 */
		function StatusCard(props) {
			const gateway = props.gateway;
			const meta = props.meta;
			const state = stateOf(gateway);
			const address = addressOf(gateway);
			const error = gateway && gateway.error && typeof gateway.error === "object" ? gateway.error : null;
			const supergateway = gateway && gateway.supergateway && typeof gateway.supergateway === "object" ? gateway.supergateway : null;
			const servers = gateway && Array.isArray(gateway.servers) ? gateway.servers.filter((entry) => entry && typeof entry === "object") : [];
			const startedAt = gateway && typeof gateway.startedAt === "number" ? gateway.startedAt : null;
			const uptimeMs = gateway && typeof gateway.uptimeMs === "number" ? gateway.uptimeMs : null;
			const url = gateway && typeof gateway.url === "string" ? gateway.url : "";
			const healthUrl = gateway && typeof gateway.healthUrl === "string" ? gateway.healthUrl : "";
			const rows = [];
			const pushRow = (key, label, value, extra) => {
				rows.push(h("div", { className: "rc-kvRow", key: key },
					h("dt", { className: "rc-kvLabel" }, label),
					h("dd", { className: "rc-kvValue" }, value, extra || null)));
			};
			pushRow("bind", t("status.bind"), address === "" ? t("state.unknown") : h("span", { className: "rc-mono" }, address));
			if (url !== "") {
				pushRow("url", t("status.endpoint"),
					h("span", { className: "rc-mono" }, url),
					h(CopyButton, { text: url, label: t("status.endpoint"), testId: "rc-copy-url" }));
			}
			if (healthUrl !== "") {
				pushRow("health", t("status.health"),
					h("span", { className: "rc-mono" }, healthUrl),
					h(CopyButton, { text: healthUrl, label: t("status.health"), testId: "rc-copy-health" }));
			}
			if (startedAt !== null && formatClock(startedAt) !== "") pushRow("started", t("status.startedAt"), formatClock(startedAt));
			if (uptimeMs !== null) pushRow("uptime", t("status.uptime"), formatDuration(uptimeMs));
			if (supergateway) pushRow("lib", t("status.gatewayLib"), gatewayLibLabel(supergateway));
			if (servers.length > 0) {
				// A single mounted server is the normal shape; the plural label only
				// exists so English does not read "1 servers".
				pushRow("servers", t(servers.length === 1 ? "status.serversOne" : "status.serversMany"),
					h("span", { className: "rc-mono" }, servers.map((entry) => (typeof entry.name === "string" ? entry.name : "")).filter((name) => name !== "").join(", ")));
			}
			const envLine = meta && typeof meta === "object"
				? t("env.line", {
					dshVersion: typeof meta.dshVersion === "string" ? meta.dshVersion : "?",
					node: typeof meta.node === "string" ? meta.node : "?",
					platform: typeof meta.platform === "string" ? meta.platform : "?",
					dataDir: typeof meta.dataDir === "string" ? meta.dataDir : "?",
				})
				: "";
			return h(Section, {
				title: t("status.title"),
				testId: "rc-status",
				head: h("span", { className: "rc-stateRow", "aria-live": "polite" },
					h(StatusDot, { state }),
					h("span", { className: "rc-stateWord", "data-state": state, "data-testid": "rc-state-word" }, stateWord(state))),
			},
			rows.length > 0 ? h("dl", { className: "rc-kv" }, rows) : h("p", { className: "rc-muted" }, t("page.loading")),
			error !== null
				? h("p", { className: "rc-statusError", role: "alert", "data-testid": "rc-status-error" },
					typeof error.message === "string" && error.message !== "" ? error.message : t("common.unknownError"),
					typeof error.code === "string" && error.code !== ""
						? h("span", { className: "rc-statusErrorCode" }, t("status.errorCode", { code: error.code }))
						: null)
				: null,
			envLine === "" ? null : h("p", { className: "rc-envLine", "data-testid": "rc-env-line" }, envLine));
		}

		/**
		 * Start / Stop / Restart, gated by the lifecycle state.
		 * @param {{state: string, busy: string, onAction: Function, onRefresh: Function}} props - controls.
		 * @returns {any} the action row.
		 */
		function ActionBar(props) {
			const allowed = allowedActions(props.state);
			const busy = typeof props.busy === "string" ? props.busy : "";
			const actionButton = (kind, labelKey, busyKey, className) => h("button", {
				type: "button",
				className: className,
				"data-testid": "rc-action-" + kind,
				"aria-busy": busy === kind ? "true" : undefined,
				disabled: busy !== "" || !allowed[kind],
				onClick: () => props.onAction(kind),
			},
			kind === "start" ? h(PlayGlyph, { size: 15 }) : (kind === "stop" ? h(StopGlyph, { size: 15 }) : h(RestartGlyph, { size: 15 })),
			t(busy === kind ? busyKey : labelKey));
			return h("div", {
				className: "rc-btnRow",
				"data-testid": "rc-actions",
				role: "group",
				"aria-label": t("actions.label"),
			},
				actionButton("start", "action.start", "action.starting", "rc-btn rc-btnFilled"),
				actionButton("stop", "action.stop", "action.stopping", "rc-btn"),
				actionButton("restart", "action.restart", "action.restarting", "rc-btn"),
				h("button", {
					type: "button",
					className: "rc-btn rc-btnSm",
					"data-testid": "rc-refresh",
					disabled: busy !== "",
					onClick: () => props.onRefresh(),
				}, h(RefreshGlyph, { size: 14 }), t("action.refresh")));
		}

		/* ================================================================ */
		/* probe card                                                        */
		/* ================================================================ */

		/**
		 * Run one handshake against the endpoint and show what came back.
		 * @param {{result: any, busy: string, disabled: boolean, onRun: Function, lastTools: string[]}} props - probe surface.
		 * @returns {any} the card element.
		 */
		function ProbeCard(props) {
			const result = props.result;
			const busy = props.busy === "probe";
			const lastTools = Array.isArray(props.lastTools) ? props.lastTools.filter((name) => typeof name === "string") : [];
			const body = [];
			if (!result) {
				body.push(h("p", { className: "rc-muted", key: "idle" }, t("probe.notTested")));
				if (lastTools.length > 0) {
					body.push(h("p", { className: "rc-muted", key: "last-label" }, t("probe.lastProbe")));
					body.push(h("ul", { className: "rc-tagList", key: "last-tools" },
						lastTools.map((name) => h("li", { className: "rc-tag", key: name }, name))));
				}
			} else if (result.status === "error") {
				body.push(h("div", { className: "rc-probeResult", "data-ok": "false", key: "failed" },
					h("p", { className: "rc-probeHead", "data-ok": "false" }, t("probe.failed")),
					h("p", { className: "rc-probeError" }, result.error)));
			} else {
				const value = result.value;
				const detail = [];
				if (value.latencyMs !== null) detail.push(h("p", { className: "rc-muted", key: "latency" }, t("probe.latency", { ms: String(value.latencyMs) })));
				detail.push(h("p", { className: "rc-muted", key: "protocol" },
					t("probe.protocol") + "：" + (value.protocolVersion === "" ? t("probe.protocolUnknown") : value.protocolVersion)));
				if (value.ok === false) {
					detail.push(h("p", { className: "rc-probeError", key: "error" }, t("probe.error", { message: value.error === "" ? t("common.unknownError") : value.error })));
				} else if (value.tools.length === 0) {
					detail.push(h("p", { className: "rc-muted", key: "no-tools" }, t("probe.noTools")));
				} else {
					detail.push(h("p", { className: "rc-muted", key: "tools-label" }, t("probe.tools")));
					detail.push(h("ul", { className: "rc-tagList", key: "tools" },
						value.tools.map((name) => h("li", { className: "rc-tag", key: name }, name))));
				}
				body.push(h("div", { className: "rc-probeResult", "data-ok": value.ok ? "true" : "false", key: "ready" },
					h("p", { className: "rc-probeHead", "data-ok": value.ok ? "true" : "false" },
						h(StatusDot, { state: value.ok ? "running" : "error" }),
						t(value.ok ? "probe.ok" : "probe.failed")),
					detail));
			}
			return h(Section, {
				title: t("probe.title"),
				description: t("probe.description"),
				testId: "rc-probe",
				actions: [h("button", {
					type: "button",
					className: "rc-btn rc-btnSm",
					"data-testid": "rc-probe-run",
					"aria-busy": busy ? "true" : undefined,
					disabled: props.disabled || props.busy !== "",
					onClick: () => props.onRun(),
				}, h(BoltGlyph, { size: 14 }), t(busy ? "probe.running" : "probe.action"))],
			}, body);
		}

		/* ================================================================ */
		/* client snippets                                                   */
		/* ================================================================ */

		/**
		 * Ready-to-paste client configuration, fetched only when asked for.
		 * A snippet names the live endpoint and embeds the current API key, so it is
		 * only ever offered while the gateway runs and only while the list still
		 * matches the state it was read from (`props.clients` is null otherwise).
		 * @param {{clients: any, running: boolean, busy: string, onLoad: Function, keySet: boolean}} props - surface.
		 * @returns {any} the card element.
		 */
		function ClientsCard(props) {
			const state = props.clients;
			const busy = props.busy === "clients";
			const running = props.running === true;
			const loaded = Boolean(state);
			const body = [];
			if (!running) {
				// Generating against a stopped gateway would hand out a snippet for
				// `http://127.0.0.1:0/…`, which looks plausible and cannot work.
				body.push(h("p", { className: "rc-muted", key: "stopped", "data-testid": "rc-clients-stopped" }, t("clients.needsRunning")));
			} else if (!state) {
				// The section already prints its description; repeating it here would make
				// an unopened card look like a rendering glitch.
				body.push(h("p", { className: "rc-muted", key: "idle" }, t("clients.idle")));
			} else if (state.status === "error") {
				body.push(h("p", { className: "rc-probeError", key: "failed" }, t("clients.failed", { message: state.error })));
			} else if (state.list.length === 0) {
				body.push(h("p", { className: "rc-muted", key: "empty" }, t("clients.empty")));
			} else {
				if (!props.keySet) body.push(h("p", { className: "rc-warnText", key: "no-key" }, t("clients.noKey")));
				body.push(h("ul", { className: "rc-snippets", key: "list" },
					state.list.map((entry) => h("li", { className: "rc-snippet", key: entry.id === "" ? entry.label : entry.id },
						h("div", { className: "rc-snippetHead" },
							h("span", { className: "rc-snippetLabel" }, entry.label),
							h("span", { className: "rc-snippetLang" }, entry.language),
							h(CopyButton, {
								text: entry.text,
								label: entry.label,
								testId: "rc-copy-client-" + (entry.id === "" ? "generic" : entry.id),
							})),
						h("pre", { className: "rc-codeBlock", "data-testid": "rc-snippet-" + (entry.id === "" ? "generic" : entry.id) }, entry.text)))));
			}
			return h(Section, {
				title: t("clients.title"),
				description: t("clients.description"),
				testId: "rc-clients",
				actions: [h("button", {
					type: "button",
					className: "rc-btn rc-btnSm",
					"data-testid": "rc-clients-load",
					"aria-busy": busy ? "true" : undefined,
					disabled: !running || props.busy !== "",
					onClick: () => props.onLoad(),
				}, h(RefreshGlyph, { size: 14 }), t(busy ? "clients.loading" : (loaded ? "clients.reload" : "clients.action")))],
			}, body);
		}

		/* ================================================================ */
		/* settings form                                                     */
		/* ================================================================ */

		/**
		 * Editable key/value rows for the extra environment.
		 * @param {{rows: object[], disabled: boolean, onChange: Function}} props - editor state.
		 * @returns {any} the editor element.
		 */
		function EnvEditor(props) {
			const rows = Array.isArray(props.rows) ? props.rows : [];
			const bad = invalidEnvKeys(rows);
			const replace = (next) => props.onChange(next);
			const setCell = (index, field, value) => {
				replace(rows.map((row, position) => (position === index ? { ...row, [field]: value } : row)));
			};
			const remove = (index) => {
				replace(rows.filter((row, position) => position !== index));
			};
			const add = () => {
				envSeq += 1;
				replace(rows.concat([{ id: "env-" + envSeq, key: "", value: "" }]));
			};
			return h("div", { className: "rc-field rc-fieldWide" },
				h("span", { className: "rc-fieldLabel" }, t("settings.env")),
				rows.length === 0
					? h("p", { className: "rc-envEmpty", "data-testid": "rc-env-empty" }, t("settings.envEmpty"))
					: h("ul", { className: "rc-envList", "data-testid": "rc-env-list" },
						rows.map((row, index) => h("li", { className: "rc-envRow", key: row.id || "row-" + index },
							h("input", {
								className: "rc-input",
								type: "text",
								value: row.key,
								placeholder: t("settings.envKey"),
								"aria-label": t("settings.envKey") + " " + String(index + 1),
								spellCheck: false,
								disabled: props.disabled,
								onChange: (event) => setCell(index, "key", event.target.value),
							}),
							h("input", {
								className: "rc-input",
								type: "text",
								value: row.value,
								placeholder: t("settings.envValue"),
								"aria-label": t("settings.envValue") + " " + String(index + 1),
								spellCheck: false,
								disabled: props.disabled,
								onChange: (event) => setCell(index, "value", event.target.value),
							}),
							h("button", {
								type: "button",
								className: "rc-iconBtn rc-iconBtnDanger",
								"data-testid": "rc-env-remove",
								"aria-label": t("settings.envRemove"),
								disabled: props.disabled,
								onClick: () => remove(index),
							}, h(TrashGlyph, { size: 15 }))))),
				bad.length > 0 ? h("p", { className: "rc-warnText", role: "alert" }, t("settings.envInvalid", { keys: bad.join(", ") })) : null,
				h("div", { className: "rc-btnRow" },
					h("button", {
						type: "button",
						className: "rc-btn rc-btnSm",
						"data-testid": "rc-env-add",
						disabled: props.disabled,
						onClick: add,
					}, h(PlusGlyph, { size: 14 }), t("settings.envAdd"))),
				h("p", { className: "rc-fieldHint" }, t("settings.envHint")));
		}

		/**
		 * The gateway settings form.
		 *
		 * Settings outcomes render inside this card: Save sits in the card's action
		 * row, and a sentence a full screen away is a sentence nobody reads.
		 * @param {any} props - draft, busy, dirty, restartRequired, disabled, notice, onChange, onSave, onLoadDefaults, onRestart, onDismissNotice.
		 * @returns {any} the card element.
		 */
		function SettingsCard(props) {
			const draft = props.draft;
			const disabled = props.disabled;
			const set = (field) => (value) => props.onChange(field, value);
			const actions = [];
			if (props.restartRequired) {
				actions.push(h("button", {
					key: "restart",
					type: "button",
					className: "rc-btn rc-btnSm",
					"data-testid": "rc-settings-restart",
					disabled: props.busy !== "",
					onClick: () => props.onRestart(),
				}, h(RestartGlyph, { size: 14 }), t("settings.restartNow")));
			}
			actions.push(h("button", {
				key: "defaults",
				type: "button",
				className: "rc-btn rc-btnSm",
				"data-testid": "rc-settings-defaults",
				"aria-busy": props.busy === "defaults" ? "true" : undefined,
				disabled: props.busy !== "",
				onClick: () => props.onLoadDefaults(),
			}, t(props.busy === "defaults" ? "settings.loadingDefaults" : "settings.loadDefaults")));
			actions.push(h("button", {
				key: "save",
				type: "button",
				className: "rc-btn rc-btnFilled rc-btnSm",
				"data-testid": "rc-settings-save",
				"aria-busy": props.busy === "settings" ? "true" : undefined,
				disabled: props.busy !== "",
				onClick: () => props.onSave(),
			}, t(props.busy === "settings" ? "settings.saving" : "settings.save")));
			return h(Section, {
				title: t("settings.title"),
				description: t("settings.description"),
				meta: props.dirty ? t("settings.unsaved") : null,
				testId: "rc-settings",
				actions,
			},
			props.notice ? h(Banner, {
				key: "notice",
				kind: props.notice.kind === "ok" ? "ok" : "error",
				testId: "rc-settings-notice",
				focusable: true,
				text: props.notice.message,
				onDismiss: typeof props.onDismissNotice === "function" ? () => props.onDismissNotice() : undefined,
			}) : null,
			// Above the first field: a "restart to apply" fact buries itself at the
			// bottom of a twelve-field form and then costs a scroll to find.
			props.restartRequired ? h(Banner, { key: "restart", kind: "warn", text: t("banner.restartRequired"), testId: "rc-restart-required" }) : null,
			h("div", { className: "rc-formGrid" },
				h(TextField, {
					id: "rc-server-name",
					label: t("settings.serverName"),
					hint: t("settings.serverNameHint"),
					value: draft.serverName,
					disabled,
					onChange: set("serverName"),
				}),
				h(TextField, {
					id: "rc-command",
					label: t("settings.command"),
					hint: t("settings.commandHint"),
					value: draft.command,
					disabled,
					onChange: set("command"),
				}),
				h(TextAreaField, {
					id: "rc-args",
					label: t("settings.args"),
					hint: t("settings.argsHint"),
					value: draft.argsText,
					rows: 3,
					wide: true,
					disabled,
					onChange: set("argsText"),
				}),
				h(TextField, {
					id: "rc-cwd",
					label: t("settings.cwd"),
					hint: t("settings.cwdHint"),
					value: draft.cwd,
					wide: true,
					disabled,
					onChange: set("cwd"),
				}),
				h(EnvEditor, {
					rows: draft.envRows,
					disabled,
					onChange: (rows) => props.onChange("envRows", rows),
				}),
				h(SelectField, {
					id: "rc-cua-consent",
					label: t("settings.cuaConsent"),
					testId: "rc-cua-consent",
					hint: draft.cuaConsent === "elicit" ? t("settings.cuaConsentHintElicit") : t("settings.cuaConsentHint"),
					value: draft.cuaConsent,
					options: CUA_CONSENT_MODES.map((mode) => ({ value: mode, label: t(CUA_CONSENT_KEYS[mode]) })),
					disabled,
					onChange: set("cuaConsent"),
				}),
				h(TextField, {
					id: "rc-host",
					label: t("settings.host"),
					hint: t("settings.hostHint"),
					value: draft.host,
					disabled,
					onChange: set("host"),
				}),
				h(TextField, {
					id: "rc-port",
					label: t("settings.port"),
					hint: t("settings.portHint"),
					type: "number",
					inputMode: "numeric",
					min: 0,
					max: 65535,
					step: 1,
					value: draft.port,
					disabled,
					onChange: set("port"),
				}),
				h(TextField, {
					id: "rc-server-path",
					label: t("settings.serverPath"),
					hint: t("settings.serverPathHint"),
					value: draft.serverPath,
					disabled,
					onChange: set("serverPath"),
				}),
				h(TextField, {
					id: "rc-health",
					label: t("settings.healthEndpoint"),
					value: draft.healthEndpoint,
					disabled,
					onChange: set("healthEndpoint"),
				}),
				h(SelectField, {
					id: "rc-log-level",
					label: t("settings.logLevel"),
					value: draft.logLevel,
					options: LOG_LEVELS.map((level) => ({ value: level, label: t(LOG_LEVEL_KEYS[level]) })),
					disabled,
					onChange: set("logLevel"),
				}),
				h(TextField, {
					id: "rc-log-limit",
					label: t("settings.logLimit"),
					hint: t("settings.logLimitHint"),
					type: "number",
					inputMode: "numeric",
					min: 1,
					max: 2000,
					step: 1,
					value: draft.logLimit,
					disabled,
					onChange: set("logLimit"),
				}),
				h(TextField, {
					id: "rc-session-timeout",
					label: t("settings.sessionTimeout"),
					hint: t("settings.sessionTimeoutHint"),
					type: "number",
					inputMode: "numeric",
					min: 0,
					step: 1,
					value: draft.sessionTimeout,
					disabled,
					onChange: set("sessionTimeout"),
				})),
			h(SwitchRow, {
				id: "rc-stateful",
				title: t("settings.stateful"),
				hint: t("settings.statefulHint"),
				checked: draft.stateful,
				disabled,
				testId: "rc-switch-stateful",
				onChange: set("stateful"),
			}),
			h(SwitchRow, {
				id: "rc-autostart",
				title: t("settings.autostart"),
				hint: t("settings.autostartHint"),
				checked: draft.autostart,
				disabled,
				testId: "rc-switch-autostart",
				onChange: set("autostart"),
			}),
			h(SwitchRow, {
				id: "rc-allow-insecure",
				title: t("settings.allowInsecureRemote"),
				hint: t("settings.allowInsecureRemoteHint"),
				checked: draft.allowInsecureRemote,
				disabled,
				testId: "rc-switch-allow-insecure",
				onChange: set("allowInsecureRemote"),
			}));
	}

		/* ================================================================ */
		/* api key card                                                      */
		/* ================================================================ */

		/**
		 * API key management.
		 *
		 * The generated value is deliberately thrown away: the Host hands the key
		 * back from `PUT /key`, but rendering it there would make a plain button
		 * press a reveal. Only the explicit Show (`GET /key`) path puts bytes on
		 * screen, and the panel drops them again when hidden.
		 * @param {any} props - gateway, revealed, busy, onGenerate, onReveal, onClear.
		 * @returns {any} the card element.
		 */
		function KeyCard(props) {
			const gateway = props.gateway;
			const keySet = Boolean(gateway && gateway.keySet === true);
			const hint = gateway && typeof gateway.keyHint === "string" ? gateway.keyHint : "";
			const revealed = props.revealed;
			const busy = typeof props.busy === "string" ? props.busy : "";
			const disabled = busy !== "";
			return h(Section, {
				title: t("key.title"),
				description: t("key.description"),
				testId: "rc-key",
			},
			h("p", {
				className: "rc-keyState",
				"data-testid": "rc-key-state",
				"data-set": keySet ? "true" : "false",
			}, keySet ? t("key.set", { hint: hint === "" ? "…" : hint }) : t("key.unset")),
			revealed
				? h("div", null,
					h("div", { className: "rc-keyRow" },
						h("code", { className: "rc-keyValue", "data-testid": "rc-key-value" }, typeof revealed.value === "string" ? revealed.value : ""),
						h(CopyButton, { text: revealed.value, label: t("key.copyLabel"), testId: "rc-copy-key" })),
					h("p", { className: "rc-fieldHint" }, t("key.revealedOnce")))
				: null,
			h("div", { className: "rc-btnRow" },
				h("button", {
					type: "button",
					className: "rc-btn rc-btnSm",
					"data-testid": "rc-key-generate",
					"aria-busy": busy === "key:generate" ? "true" : undefined,
					disabled,
					onClick: () => props.onGenerate(),
				}, t(busy === "key:generate" ? "key.generating" : "key.generate")),
				h("button", {
					type: "button",
					className: "rc-btn rc-btnSm",
					"data-testid": "rc-key-reveal",
					"aria-pressed": revealed ? "true" : "false",
					"aria-busy": busy === "key:reveal" ? "true" : undefined,
					disabled: disabled || !keySet,
					onClick: () => props.onReveal(),
				}, t(revealed ? "key.hide" : (busy === "key:reveal" ? "key.revealing" : "key.reveal"))),
				h("button", {
					type: "button",
					className: "rc-btn rc-btnSm rc-btnDanger",
					"data-testid": "rc-key-clear",
					"aria-busy": busy === "key:clear" ? "true" : undefined,
					disabled: disabled || !keySet,
					onClick: () => props.onClear(),
				}, h(TrashGlyph, { size: 14 }), t(busy === "key:clear" ? "key.clearing" : "key.clear"))));
		}

		/* ================================================================ */
		/* logs card                                                         */
		/* ================================================================ */

		/**
		 * The gateway log ring, newest first.
		 * @param {{logs: object[], busy: string, disabled: boolean, onClear: Function}} props - log surface.
		 * @returns {any} the card element.
		 */
		function LogsCard(props) {
			const ordered = logsNewestFirst(props.logs);
			const busy = props.busy === "logs";
			const levelKey = (level) => {
				if (level === "error") return "logs.level.error";
				if (level === "debug") return "logs.level.debug";
				return "logs.level.info";
			};
			return h(Section, {
				title: t("logs.title"),
				meta: t("logs.count", { count: String(ordered.length) }),
				testId: "rc-logs",
				actions: [h("button", {
					type: "button",
					className: "rc-btn rc-btnSm",
					"data-testid": "rc-logs-clear",
					"aria-busy": busy ? "true" : undefined,
					disabled: props.disabled || props.busy !== "" || ordered.length === 0,
					onClick: () => props.onClear(),
				}, h(TrashGlyph, { size: 14 }), t(busy ? "logs.clearing" : "logs.clear"))],
			},
			ordered.length === 0
				? h("p", { className: "rc-muted", "data-testid": "rc-logs-empty" }, t("logs.empty"))
				: h("ol", { className: "rc-logs", "data-testid": "rc-log-list" },
					ordered.map((entry, index) => {
						const level = typeof entry.level === "string" ? entry.level : "info";
						return h("li", {
							className: "rc-log",
							key: String(index) + ":" + String(entry.at),
							"data-level": level,
						},
						h("span", { className: "rc-logTime" }, formatClock(entry.at)),
						h("span", { className: "rc-logLevel" }, t(levelKey(level))),
						h("span", { className: "rc-logText" }, typeof entry.text === "string" ? entry.text : ""));
					})));
		}

		/* ================================================================ */
		/* management page                                                   */
		/* ================================================================ */

		/**
		 * The management console: status, actions, probe, clients, settings, key, logs.
		 *
		 * Every mutation follows the same shape — claim the busy flag, call once,
		 * fold the answer back into the shared state, and surface the failure as
		 * text — so a slow Host and a rejecting Host behave the same way to the
		 * person watching.
		 * @returns {any} the page element.
		 */
		function RemoteCuaPage() {
			const live = useCuaState();
			const data = live.data;
			const gateway = gatewayOf(data);
			const settings = settingsOf(data);
			const meta = metaOf(data);
			const logs = logsOf(data);
			const state = stateOf(gateway);
			const [busy, setBusy] = useState("");
			const [notice, setNotice] = useState(null);
			const [settingsNotice, setSettingsNotice] = useState(null);
			const [probe, setProbe] = useState(null);
			const [clients, setClients] = useState(null);
			const [revealed, setRevealed] = useState(null);
			const [savedRestart, setSavedRestart] = useState(false);
			const [dirty, setDirty] = useState(false);
			const [draft, setDraft] = useState(() => formFromSettings(settingsOf(stateCache)));
			/** Bumped on every key mutation: a snippet built with the old key is stale. */
			const [keyEpoch, setKeyEpoch] = useState(0);
			// The Host reports `restartRequired` on the state envelope too, so the
			// notice survives a reload; the `PUT /settings` answer is the same fact a
			// moment earlier, and covers a Host that only sends it there.
			const restartRequired = savedRestart || Boolean(data && data.restartRequired === true);
			/** What a page-level success message is currently allowed to describe. */
			const liveSignature = stateSignatureOf(data);
			/** What a fresh snippet would have to be built from. */
			const clientsSignature = clientsSignatureOf(data, keyEpoch);
			const controllersRef = useRef(null);
			if (controllersRef.current === null) controllersRef.current = new Set();
			const mountedRef = useRef(true);
			/** One in-flight mutation at a time; see `claim` for why this is a ref. */
			const inFlightRef = useRef(false);
			const settingsSignature = data ? JSON.stringify(settings) : "";
			useEffect(() => {
				mountedRef.current = true;
				const controllers = controllersRef.current;
				return () => {
					mountedRef.current = false;
					for (const controller of controllers) {
						try {
							controller.abort();
						} catch {
							/* an aborted controller cannot fail twice */
						}
					}
					controllers.clear();
				};
			}, []);
			useEffect(() => {
				// Re-hydrate the form from the Host only while the user has not typed:
				// a poll that lands mid-edit must never overwrite their draft.
				if (dirty) return;
				setDraft(formFromSettings(settings));
			}, [settingsSignature, dirty]);
			useEffect(() => {
				// A success message that outlives its subject is worse than none: the
				// poll gives the transition, so "Gateway started." can never sit above a
				// gateway that has since stopped or failed. Failures are left alone —
				// one that clears itself is one nobody read.
				setNotice((current) => prunedNotice(current, liveSignature));
			}, [liveSignature]);
			const call = useCallback((options) => {
				const controller = typeof AbortController === "function" ? new AbortController() : null;
				if (controller) {
					controllersRef.current.add(controller);
					liveRequests.add(controller);
				}
				return apiFetch(options.path, {
					method: options.method,
					body: options.body,
					signal: controller ? controller.signal : undefined,
				}).finally(() => {
					if (!controller) return;
					controllersRef.current.delete(controller);
					liveRequests.delete(controller);
				});
			}, []);
			/**
			 * Raise a message in one of the two notice scopes.
			 *
			 * Page notices sit above every section; settings notices render inside the
			 * settings card, right under the Save button that raised them. A message is
			 * never printed in both places — two copies of one sentence read as noise.
			 * @param {"page"|"settings"} scope - where the message belongs.
			 * @param {any} value - `{ kind, message, signature? }` or null to clear.
			 * @returns {void}
			 */
			const setScopedNotice = (scope, value) => {
				if (scope === "settings") setSettingsNotice(value);
				else setNotice(value);
			};

			/**
			 * The signature a page-level success message is stamped with.
			 *
			 * A mutation answer carrying a fresh envelope is newer than the render that
			 * started the request, so it wins; otherwise the state already on screen is
			 * the best available description of what the message is about.
			 * @param {any} answer - the mutation answer, or null.
			 * @returns {string} the fingerprint to stamp.
			 */
			const stampFor = (answer) => stateSignatureOf(gatewayOf(answer) ? answer : data);

			/**
			 * Build a success message that `prunedNotice` can retire by itself.
			 * @param {any} answer - the mutation answer, or null.
			 * @param {string} message - already-translated sentence.
			 * @returns {{kind: string, message: string, signature: string}} the notice.
			 */
			const okNotice = (answer, message) => ({ kind: "ok", message, signature: stampFor(answer) });

			const fail = (key, failure, scope) => {
				if (isAbortError(failure)) return;
				if (typeof key !== "string") return;
				setScopedNotice(scope, { kind: "error", message: t(key, { message: errorMessage(failure) }) });
			};
			/**
			 * Claim the one in-flight slot this page has.
			 *
			 * The guard lives in a ref, not in the `busy` state: two clicks in the same
			 * frame both read the pre-render state, and a Restart button is exactly
			 * where a double click happens.
			 * @param {string} label - busy label to publish while the request runs.
			 * @returns {boolean} whether the claim succeeded.
			 */
			const claim = (label) => {
				if (inFlightRef.current) return false;
				inFlightRef.current = true;
				setBusy(label);
				return true;
			};

			/** Release the in-flight slot after a settled request. */
			const release = () => {
				inFlightRef.current = false;
				if (mountedRef.current) setBusy("");
			};

			/**
			 * Run one guarded request and fold the answer back into the page.
			 * @param {string} label - busy label for this request.
			 * @param {any} options - `{ path, method?, body?, failureKey?, failureScope? }`.
			 * @param {{ok: (payload: any) => void, error?: (failure: any) => void}} handlers - outcomes.
			 * @returns {void}
			 */
			const mutate = (label, options, handlers) => {
				if (!claim(label)) return;
				call(options)
					.then((payload) => {
						if (mountedRef.current) handlers.ok(payload);
					})
					.catch((failure) => {
						if (!mountedRef.current || isAbortError(failure)) return;
						if (handlers.error) handlers.error(failure);
						else fail(options.failureKey, failure, options.failureScope);
					})
					.finally(release);
			};

			const runAction = (kind) => {
				if (!hasOwn(ACTION_NOTICE, kind) || !hasOwn(ROUTES, kind)) return;
				setNotice(null);
				mutate(kind, { method: "POST", path: ROUTES[kind], failureKey: ACTION_FAILURE[kind] }, {
					ok: (payload) => {
						if (!live.apply(payload)) void live.reload({ quiet: true });
						setNotice(okNotice(payload, t(ACTION_NOTICE[kind])));
						if (kind === "restart") {
							// The restart applied whatever the settings card still asked for,
							// so both the pending notice and the card's confirmation are done.
							// A failed restart keeps them: the settings really are saved and a
							// restart really is still pending.
							setSavedRestart(false);
							setSettingsNotice(null);
						}
					},
					error: (failure) => {
						fail(ACTION_FAILURE[kind], failure);
						void live.reload({ quiet: true });
					},
				});
			};

			const runProbe = () => {
				setProbe(null);
				mutate("probe", { method: "POST", path: ROUTES.probe }, {
					ok: (payload) => setProbe({ status: "ready", value: probeResultOf(payload) }),
					error: (failure) => setProbe({ status: "error", error: errorMessage(failure) }),
				});
			};

			const loadClients = () => {
				const signature = clientsSignature;
				mutate("clients", { path: ROUTES.clients }, {
					ok: (payload) => setClients({ status: "ready", signature, list: clientsOf(payload), error: null }),
					error: (failure) => setClients({ status: "error", signature, list: [], error: errorMessage(failure) }),
				});
			};

			/**
			 * Re-read the snippets in the background when their inputs moved.
			 *
			 * This deliberately does not take the in-flight slot the buttons use: it
			 * fires on a poll, and swallowing a Save the person clicked at that moment
			 * would be worse than the stale list it fixes. A failed background read just
			 * drops the cache instead of raising an error nobody asked for.
			 * @returns {void}
			 */
			const refreshClients = () => {
				const signature = clientsSignature;
				call({ path: ROUTES.clients })
					.then((payload) => {
						if (!mountedRef.current) return;
						setClients({ status: "ready", signature, list: clientsOf(payload), error: null });
					})
					.catch((failure) => {
						if (!mountedRef.current || isAbortError(failure)) return;
						setClients(null);
					});
			};

			useEffect(() => {
				// Never render a snippet that disagrees with the state it was built from.
				// Re-read while the gateway can still answer; otherwise drop it, because a
				// stopped gateway has no endpoint for the snippet to name.
				if (!clients || clients.signature === clientsSignature) return;
				if (state !== "running") {
					setClients(null);
					return;
				}
				refreshClients();
			}, [clients, clientsSignature, state]);

			const saveSettings = () => {
				setSettingsNotice(null);
				mutate("settings", {
					method: "PUT",
					path: ROUTES.settings,
					body: settingsPatchFromForm(draft),
					failureKey: "notice.settingsFailed",
					failureScope: "settings",
				}, {
					ok: (payload) => {
						// The contract answers `{ ok, restartRequired, state }`. Some builds
						// answer with just the settings document, so an answer without a
						// `gateway` block falls back to a quiet re-read instead of guessing.
						const envelope = payload && payload.state && typeof payload.state === "object" ? payload.state : null;
						const applied = envelope !== null && live.apply(envelope);
						if (!applied) void live.reload({ quiet: true });
						const needsRestart = Boolean(payload && payload.restartRequired === true);
						setSavedRestart(needsRestart);
						setDirty(false);
						if (applied) setDraft(formFromSettings(settingsOf(envelope)));
						// "Restart to apply" is the durable half of this answer and it has its
						// own banner above the fields; the sentence only confirms the write.
						setSettingsNotice({ kind: "ok", message: t("notice.settingsSaved") });
					},
				});
			};

			const loadDefaults = () => {
				setSettingsNotice(null);
				mutate("defaults", { path: ROUTES.defaults, failureKey: "notice.defaultsFailed", failureScope: "settings" }, {
					ok: (payload) => {
						const defaults = payload && payload.defaults && typeof payload.defaults === "object" ? payload.defaults : null;
						if (defaults === null) return;
						setDraft(formFromSettings(defaults));
						setDirty(true);
						setSettingsNotice({ kind: "ok", message: t("notice.defaultsLoaded") });
					},
				});
			};

			// The key routes answer `{ keySet, keyHint, value? }`, not a state
			// envelope, so each success re-reads the state instead of patching it
			// locally — one source of truth for what the Host actually stored.
			const generateKey = () => {
				setRevealed(null);
				// An empty object, not "no body": the Host accepts a bodyless write,
				// but sending the media type keeps this request correct on its own
				// terms rather than relying on the other side's leniency.
				mutate("key:generate", { method: "PUT", path: ROUTES.key, body: {}, failureKey: "notice.keyFailed" }, {
					ok: () => {
						setKeyEpoch((epoch) => epoch + 1);
						setNotice(okNotice(null, t("notice.keyGenerated")));
						void live.reload({ quiet: true });
					},
				});
			};

			const revealKey = () => {
				if (revealed) {
					setRevealed(null);
					return;
				}
				mutate("key:reveal", { path: ROUTES.key, failureKey: "notice.keyFailed" }, {
					ok: (payload) => setRevealed({ value: payload && typeof payload.value === "string" ? payload.value : "" }),
				});
			};

			const clearKey = () => {
				setRevealed(null);
				mutate("key:clear", { method: "DELETE", path: ROUTES.key, failureKey: "notice.keyFailed" }, {
					ok: () => {
						setKeyEpoch((epoch) => epoch + 1);
						setNotice(okNotice(null, t("notice.keyCleared")));
						void live.reload({ quiet: true });
					},
				});
			};

			const clearLogs = () => {
				mutate("logs", { method: "DELETE", path: ROUTES.logs, failureKey: "notice.logsFailed" }, {
					ok: () => {
						setNotice(okNotice(null, t("notice.logsCleared")));
						void live.reload({ quiet: true });
					},
				});
			};

			const changeField = (field, value) => {
				// The card's message answered the previous attempt; typing starts a new one.
				setSettingsNotice(null);
				setDirty(true);
				setDraft((previous) => ({ ...previous, [field]: value }));
			};

			const banners = [];
			if (live.error) {
				banners.push(h(Banner, {
					key: "load-error",
					testId: "rc-load-error",
					kind: "error",
					text: t("banner.loadFailed", { message: live.error }) + (data ? " " + t("banner.stale") : ""),
				}));
			}
			const exposure = data ? exposureOf(gateway, settings) : null;
			if (exposure !== null && exposure.exposed) {
				banners.push(h(Banner, {
					key: "exposure",
					testId: "rc-exposure",
					kind: "warn",
					title: t("banner.insecureTitle"),
					text: exposure.allowed
						? t("banner.insecureAllowed", { address: exposure.address })
						: t("banner.insecureBody", { address: exposure.address }),
				}));
			}
			if (gateway && Array.isArray(gateway.warnings)) {
				gateway.warnings.forEach((warning, index) => {
					if (!warning || typeof warning !== "object") return;
					const text = typeof warning.message === "string" && warning.message !== ""
						? warning.message
						: (typeof warning.code === "string" ? warning.code : "");
					if (text === "") return;
					banners.push(h(Banner, { key: "warning-" + index, testId: "rc-warning-" + index, kind: "warn", text }));
				});
			}
			if (notice) {
				banners.push(h(Banner, {
					key: "notice",
					testId: "rc-notice",
					kind: notice.kind,
					focusable: true,
					text: notice.message,
					onDismiss: () => setNotice(null),
				}));
			}

			const sections = [];
			if (!data) {
				sections.push(h("div", { className: "rc-loading", key: "loading", "aria-busy": "true", "data-testid": "rc-loading" },
					h("div", { className: "rc-skelRow" }),
					h("div", { className: "rc-skelRow" }),
					h("p", { className: "rc-muted" }, live.status === "error" ? t("page.unreachable") : t("page.loading"))));
			} else {
				sections.push(h(StatusCard, { key: "status", gateway, meta }));
				sections.push(h(ActionBar, {
					key: "actions",
					state,
					busy,
					onAction: runAction,
					onRefresh: () => { if (busy === "") void live.reload(); },
				}));
				sections.push(h(ProbeCard, {
					key: "probe",
					result: probe,
					busy,
					disabled: !gateway || (state !== "running" && state !== "starting"),
					lastTools: meta && Array.isArray(meta.tools) ? meta.tools : [],
					onRun: runProbe,
				}));
				sections.push(h(ClientsCard, {
					key: "clients",
					// Only a list that still matches the live endpoint and key is shown.
					clients: clients && clients.signature === clientsSignature ? clients : null,
					running: state === "running",
					busy,
					keySet: Boolean(gateway && gateway.keySet === true),
					onLoad: loadClients,
				}));
				sections.push(h(SettingsCard, {
					key: "settings",
					draft,
					busy,
					dirty,
					restartRequired,
					notice: settingsNotice,
					onDismissNotice: () => setSettingsNotice(null),
					disabled: busy === "settings" || busy === "defaults",
					onChange: changeField,
					onSave: saveSettings,
					onLoadDefaults: loadDefaults,
					onRestart: () => runAction("restart"),
				}));
				sections.push(h(KeyCard, {
					key: "key",
					gateway,
					revealed,
					busy,
					onGenerate: generateKey,
					onReveal: revealKey,
					onClear: clearKey,
				}));
				sections.push(h(LogsCard, {
					key: "logs",
					logs,
					busy,
					disabled: !gateway,
					onClear: clearLogs,
				}));
				sections.push(h("p", { key: "hint", className: "rc-footerHint", "data-testid": "rc-footer-hint" }, t("page.footerHint")));
			}

			return h("div", {
				className: "rc-root",
				"data-testid": "rc-page",
			},
			h("div", { className: "rc-pane" },
				banners,
				sections));
		}

		/**
		 * The plugin row's native configuration page in the Plugins panel.
		 *
		 * The bundle's Loader row declares no `config` on purpose: every runtime
		 * setting belongs to the page's own form and is persisted by the Host, so
		 * the slot owner's `form` object is intentionally unused here. The row's
		 * `description` in the profile's locale is what the collapsed row shows, so
		 * there is no separate summary surface to keep in sync.
		 * @param {{form?: any}} [props] - slot owner props.
		 * @returns {any} the console.
		 */
		function RemoteCuaConfigPage() {
			return h(RemoteCuaPage, {});
		}

		/* ================================================================ */
		/* plugin                                                            */
		/* ================================================================ */

		/**
		 * Install the browser half: dictionaries, stylesheet, and the plugin row's
		 * management page.
		 *
		 * Every registration is wrapped in `ctx.effect` so the Cordis lifecycle owns
		 * its teardown. Nothing here starts a timer or a request: the page owns its
		 * poll, so a scope that never opens the panel never touches the Host.
		 * @param {any} ctx - Cordis plugin context with `slots` and `locale`.
		 * @returns {void}
		 */
		function apply(ctx) {
			ctx.effect(() => ctx.locale.register(NS, { zh, en }), "remote-cua: dictionaries");
			if (ctx.locale && typeof ctx.locale.bind === "function") tt = ctx.locale.bind(NS);
			ctx.effect(() => mountCss(), "remote-cua: stylesheet");
			ctx.effect(() => disposeRuntime, "remote-cua: timers and requests");

			// Default management entry: the native configuration page of this bundle's
			// Loader row. The plugin manager declares the slot when its own page
			// registers, so `inject` waits for it and degrades to no entry when that
			// panel is not composed. The key is the bundle package name plus the row
			// id the bundle patch declares.
			ctx.effect(() => ctx.slots.inject(SLOT_NAME, () => ctx.slots.register({
				name: SLOT_NAME,
				key: ROW_CONFIG_KEY,
				locale: NS,
			}, RemoteCuaConfigPage)), "remote-cua: plugin row config");
		}

		exports.name = "remote-cua-client";
		exports.inject = ["slots", "locale"];
		exports.apply = apply;
		exports.__rcTest = {
			RemoteCuaConfigPage,
			RemoteCuaPage,
			StatusCard,
			ActionBar,
			ProbeCard,
			ClientsCard,
			SettingsCard,
			EnvEditor,
			KeyCard,
			LogsCard,
			Section,
			Banner,
			Switch,
			SwitchRow,
			TextField,
			TextAreaField,
			SelectField,
			CopyButton,
			StatusDot,
			apply,
			mountCss,
			disposeRuntime,
			setTestRuntime,
			seedState: (payload) => {
				const previous = stateCache;
				stateCache = payload && typeof payload === "object" ? payload : null;
				return previous;
			},
			stateCache: () => stateCache,
			t,
			errorMessage,
			gatewayOf,
			settingsOf,
			metaOf,
			logsOf,
			logsNewestFirst,
			stateOf,
			stateWord,
			allowedActions,
			isLoopbackHost,
			exposureOf,
			addressOf,
			formatDuration,
			formatClock,
			gatewayLibLabel,
			argsToText,
			textToArgs,
			envToRows,
			rowsToEnv,
			invalidEnvKeys,
			numberOrRaw,
			formFromSettings,
			settingsPatchFromForm,
			snippetText,
			clientsOf,
			stateSignatureOf,
			clientsSignatureOf,
			prunedNotice,
			probeResultOf,
			CSS,
			zh,
			en,
			NS,
			API_BASE,
			POLL_MS,
			ROUTES,
			ROW_CONFIG_KEY,
			SLOT_NAME,
			PACKAGE_ID,
			ROW_ID,
		};
		return module.exports;
	}
});

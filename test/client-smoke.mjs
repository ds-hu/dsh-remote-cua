#!/usr/bin/env node
/**
 * Evaluate the dsh-remote-cua browser bundle against a mock Cordis context.
 *
 * The browser half is a hand-written classic script that registers a lazy
 * factory with `window.__ModuleLoader__`; no bundler or type-checker ever looks
 * at it, so this script is its compiler. It runs the real file in a `vm` with a
 * fake browser, calls the real factory with a fake `require`, calls the real
 * `apply` with a mock Cordis context, and asserts the registrations the Web
 * shell depends on were actually made: the management console on the plugin
 * row's native configuration page, the `remoteCua` locale dictionaries, and the
 * one stylesheet tag this plugin owns.
 *
 * Some checks are static (module-loader format, `require("react")` only, the
 * `/remote-cua/api` prefix, DSH theme tokens instead of colours): the client may
 * never require anything but `react`, it must stay in module-loader format, and
 * its CSS may only read `--dsw-alias-*` tokens.
 *
 * Offline: nothing here touches the network, the Host or a browser.
 *
 * Run: node test/client-smoke.mjs
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const clientPath = join(root, 'lib/client.js');
const cssPath = join(root, 'lib/client.css');
const packageJson = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const packageName = packageJson.name;
const patchSource = readFileSync(join(root, 'cordis.patch.yml'), 'utf8');
const patchRowId = /^[ \t]*-[ \t]*id:[ \t]*(\S+)[ \t]*$/mu.exec(patchSource)?.[1] ?? '';

/**
 * Every `--dsw-alias-*` token the stylesheet may read.
 *
 * Frozen with the plugin: a color that is not in this list does not exist in the
 * DSH Web theme and would render as an unstyled fallback in one theme or the
 * other, so the audit rejects it rather than trusting review.
 */
const ALLOWED_TOKENS = new Set([
	'--dsw-alias-bg-base',
	'--dsw-alias-bg-layer-1',
	'--dsw-alias-bg-layer-2',
	'--dsw-alias-bg-mask-1',
	'--dsw-alias-bg-mask-2',
	'--dsw-alias-bg-module-platform',
	'--dsw-alias-bg-skeleton',
	'--dsw-alias-border-l2',
	'--dsw-alias-border-l3',
	'--dsw-alias-button-primary-fill',
	'--dsw-alias-button-primary-hover',
	'--dsw-alias-fill-l1',
	'--dsw-alias-fill-l2',
	'--dsw-alias-interactive-bg-hover',
	'--dsw-alias-interactive-bg-hover-danger',
	'--dsw-alias-label-primary',
	'--dsw-alias-label-primary-foreground',
	'--dsw-alias-label-secondary',
	'--dsw-alias-label-tertiary',
	'--dsw-alias-scrollbar-bg-l2',
	'--dsw-alias-settings-card-fill',
	'--dsw-alias-settings-card-stroke',
	'--dsw-alias-state-business-primary',
	'--dsw-alias-state-error-primary',
	'--dsw-alias-state-success-primary',
	'--dsw-alias-state-warn-label',
	'--dsw-alias-state-warn-primary',
	'--dsw-alias-switch-thumb',
]);

/** Slot keys may be dotted; they are not locale keys. */
const NON_LOCALE_DOTTED = new Set(['plugins.row.config']);

/** The routes docs/CONTRACT.md freezes, as they appear in the bundle. */
const CONTRACT_PATHS = ['/state', '/start', '/stop', '/restart', '/probe', '/settings', '/defaults', '/key', '/clients', '/logs'];

const failures = [];

/**
 * Run one labelled assertion without aborting the audit.
 * @param {string} label - What is being checked.
 * @param {() => any} fn - The check, sync or async.
 * @returns {Promise<void>} resolves once the check ran.
 */
async function check(label, fn) {
	try {
		await fn();
		process.stdout.write(`ok   ${label}\n`);
	} catch (error) {
		failures.push(`${label}: ${error.message}`);
		process.stdout.write(`FAIL ${label}\n     ${String(error.message).split('\n').join('\n     ')}\n`);
	}
}

/** Convert a value that may come from another vm realm into plain host data. */
function plain(value) {
	return JSON.parse(JSON.stringify(value));
}

/** Let the microtask queue drain so `apply()`'s promises settle. */
function flush() {
	return new Promise((done) => setImmediate(done));
}

/* ================================================================ */
/* static checks: the shipped files                                  */
/* ================================================================ */

const source = existsSync(clientPath) ? readFileSync(clientPath, 'utf8') : '';
const cssSource = existsSync(cssPath) ? readFileSync(cssPath, 'utf8') : '';
let loadError = null;

await check('lib/client.js exists and is not empty', () => {
	assert.ok(existsSync(clientPath), 'lib/client.js is missing — the Web shell has no browser half to load');
	assert.ok(source.trim().length > 0, 'lib/client.js is empty');
});

await check('lib/client.js parses as a classic script', () => {
	assert.doesNotThrow(() => new vm.Script(source, { filename: 'lib/client.js' }), 'lib/client.js has a syntax error');
});

await check('the browser half is in module-loader format', () => {
	assert.ok(source.includes('window.__ModuleLoader__.load('), 'lib/client.js does not call window.__ModuleLoader__.load(...)');
	assert.ok(source.includes('id: "@ds-hu/dsh-remote-cua"'), 'the registration id must be "@ds-hu/dsh-remote-cua"');
	assert.ok(source.includes('factory: (require) =>'), 'the registration needs a factory taking require');
	assert.ok(source.trimEnd().endsWith('});'), 'the module-loader wrapper is not closed at end of file');
	const statements = [...source.matchAll(/^[ \t]*(?:import|export)\b/gu)].map((match) => match[0]);
	assert.deepEqual(statements, [], `module-loader format forbids ESM statements, found: ${JSON.stringify(statements)}`);
});

await check('the browser half never references a bare React global', () => {
	const bare = [...source.matchAll(/\bReact\./gu)].map((match) => match[0]);
	assert.deepEqual(bare, [], `the factory only binds "react"; bare React.* references would crash: ${bare.join(', ')}`);
});

await check('the browser half requires nothing except react', () => {
	const required = [...source.matchAll(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/gu)].map((match) => match[1]);
	const unexpected = required.filter((specifier) => specifier !== 'react');
	assert.deepEqual(unexpected, [], `lib/client.js requires ${unexpected.join(', ')}; only "react" exists in the shell's client module table`);
	assert.deepEqual(required, ['react'], 'lib/client.js must obtain React through exactly one require("react")');
	const calls = [...source.matchAll(/\brequire\s*\(/gu)].length;
	assert.equal(calls, required.length, 'every require() call must be a string literal; the shell cannot resolve a dynamic specifier');
});

await check('the browser half talks only to /remote-cua/api', () => {
	assert.ok(source.includes('"/remote-cua/api"'), 'lib/client.js does not contain the API base "/remote-cua/api"');
	const literals = [...source.matchAll(/["'`](\/[^"'`\s]{1,})["'`]/gu)].map((match) => match[1]);
	const foreign = literals.filter((path) => /^\/[a-z-]+\/api/u.test(path) && !path.startsWith('/remote-cua/api'));
	assert.deepEqual(foreign, [], `unexpected API path literal(s): ${foreign.join(', ')}`);
	for (const path of CONTRACT_PATHS) {
		assert.ok(source.includes(`"${path}"`), `the browser half never names the contract route ${path}`);
	}
});

await check('the browser half only renders UI (no model-facing tools or Loader rows)', () => {
	assert.ok(!/\bctx\.tools\b/u.test(source), 'the browser half must not touch ctx.tools');
	assert.ok(!/\btools\.register\(/u.test(source), 'the browser half must not register a model-facing tool');
	assert.ok(!/cordis\.patch\.yml/u.test(source), 'the browser half must not edit Loader rows');
	assert.ok(!/dangerouslySetInnerHTML/u.test(source), 'React innerHTML injection is forbidden');
	assert.ok(!/\.innerHTML\s*=/u.test(source), 'the client may not write innerHTML');
	assert.ok(!/document\.(?:body|write|getElementsByTagName)/u.test(source), 'the client may not reach outside its own subtree');
	assert.ok(!/(?:local|session)Storage/u.test(source), 'panel state comes from the Host, not from browser storage');
});

await check('the polling interval is owned by one mounted effect', () => {
	const intervals = [...source.matchAll(/\bsetInterval\s*\(/gu)].length;
	assert.equal(intervals, 1, `expected exactly one setInterval (the mounted poll), found ${intervals}`);
	assert.ok(source.includes('}, POLL_MS);'), 'the poll interval must use POLL_MS');
	assert.ok(source.includes('timers.add(timer)'), 'the poll interval must be registered with the module disposer');
	assert.ok(source.includes('clearTimer(timer)'), 'the mounted effect must clear its interval on unmount');
	assert.ok(source.includes('setSnapshot'), 'the poll must publish the answer into component state');
});

await check('every className the client renders is rc-prefixed', () => {
	const classes = new Set();
	for (const match of source.matchAll(/className:\s*"([^"]*)"/gu)) {
		for (const token of match[1].split(/\s+/u)) if (token !== '') classes.add(token);
	}
	const offenders = [...classes].filter((token) => !token.startsWith('rc-'));
	assert.deepEqual(offenders, [], `class names must be rc-prefixed and never generic: ${offenders.join(', ')}`);
	assert.ok(classes.size >= 40, `expected a real stylesheet surface, found ${classes.size} class names`);
});

await check('lib/client.css exists and mirrors the stylesheet injected by mountCss()', () => {
	assert.ok(existsSync(cssPath), 'lib/client.css is missing');
	assert.ok(cssSource.trim().length > 0, 'lib/client.css is empty');
	const inline = /const CSS = `\n([\s\S]*?)`;\n/u.exec(source);
	assert.ok(inline, 'lib/client.js contains no `const CSS = ` template literal');
	assert.equal(inline[1].trim(), cssSource.trim(), 'lib/client.css has drifted from the inline stylesheet');
});

await check('the stylesheet uses only --dsw-alias-* tokens and no literal colours', () => {
	const colourLiterals = [...cssSource.matchAll(/#[0-9a-fA-F]{3,8}\b|\b(?:rgb|hsl)a?\(/gu)].map((match) => match[0]);
	assert.deepEqual(colourLiterals, [], `hard-coded colours are forbidden, found: ${colourLiterals.join(', ')}`);
	const referenced = [...new Set([...cssSource.matchAll(/var\(\s*(--[a-z0-9-]+)/gu)].map((match) => match[1]))];
	assert.ok(referenced.length >= 15, `the stylesheet should be theme-driven, only ${referenced.length} tokens found`);
	const unknown = referenced.filter((name) => !ALLOWED_TOKENS.has(name));
	assert.deepEqual(unknown, [], `the stylesheet reads tokens outside the frozen alias set: ${unknown.join(', ')}`);
});

await check('every stylesheet selector is rc-scoped', () => {
	const selectors = cssSource.replace(/\/\*[\s\S]*?\*\//gu, '');
	const classes = [...new Set([...selectors.matchAll(/\.([a-zA-Z][a-zA-Z0-9_-]*)/gu)].map((match) => match[1]))];
	const offenders = classes.filter((name) => !name.startsWith('rc-'));
	assert.deepEqual(offenders, [], `stylesheet class names must be rc-prefixed: ${offenders.join(', ')}`);
	assert.ok(classes.length >= 40, `the stylesheet looks incomplete (${classes.length} classes)`);
	assert.ok(!/^\s*(?:html|body|:root)\s*\{/mu.test(selectors), 'the stylesheet must not style the page shell');
});

/* ================================================================ */
/* fake browser + Cordis context                                     */
/* ================================================================ */

/**
 * A DOM with exactly one <head>, style-tag creation and the attribute query the
 * CSS-injection idiom uses to stay idempotent.
 * @param {object[]} appended - receives nodes appended to <head>.
 * @returns {object} the fake document.
 */
function createDocument(appended) {
	const makeNode = (tagName) => ({
		tagName,
		dataset: {},
		style: {},
		attrs: {},
		textContent: '',
		children: [],
		parentNode: null,
		setAttribute(name, value) {
			this.attrs[name] = String(value);
		},
		getAttribute(name) {
			return this.attrs[name] ?? null;
		},
		appendChild(child) {
			child.parentNode = this;
			this.children.push(child);
			return child;
		},
		removeChild(child) {
			const index = this.children.indexOf(child);
			if (index >= 0) this.children.splice(index, 1);
			child.parentNode = null;
			return child;
		},
		remove() {
			if (this.parentNode) this.parentNode.removeChild(this);
		},
	});
	const head = makeNode('head');
	head.appendChild = (child) => {
		child.parentNode = head;
		appended.push(child);
		return child;
	};
	head.removeChild = (child) => {
		const index = appended.indexOf(child);
		if (index >= 0) appended.splice(index, 1);
		child.parentNode = null;
		return child;
	};
	head.children = appended;
	const body = makeNode('body');
	return {
		head,
		body,
		documentElement: makeNode('html'),
		activeElement: null,
		visibilityState: 'visible',
		querySelector(selector) {
			const match = /^style\[data-plugin="(.+)"\]$/u.exec(selector);
			if (!match) return null;
			return appended.find((node) => node.tagName === 'style' && node.dataset.plugin === match[1]) ?? null;
		},
		querySelectorAll: () => [],
		createElement: (tagName) => makeNode(tagName),
		createTextNode: (text) => ({ nodeType: 3, textContent: text }),
		addEventListener: () => {},
		removeEventListener: () => {},
	};
}

/**
 * A React stand-in: enough for a module to build element trees, never enough to
 * render them. Effects never run, so a component's first render is the whole
 * story — which is exactly what makes the render assertions deterministic.
 * @returns {object} the fake react module.
 */
function createReact() {
	const createElement = (type, props, ...children) => ({ type, props: { ...(props ?? {}), children } });
	return {
		createElement,
		Fragment: 'Fragment',
		useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
		useEffect: () => {},
		useLayoutEffect: () => {},
		useRef: (value) => ({ current: value }),
		useCallback: (fn) => fn,
		useMemo: (factory) => factory(),
	};
}

/** Fake timers that record every interval/timeout and whether it was cleared. */
function createTimers() {
	const created = [];
	const record = (kind) => {
		const id = created.length + 1;
		created.push({ id, kind, cleared: false });
		return id;
	};
	const clear = (id) => {
		const timer = created.find((candidate) => candidate.id === id);
		if (timer !== undefined) timer.cleared = true;
	};
	return {
		created,
		setTimeout: () => record('timeout'),
		clearTimeout: (id) => clear(id),
		setInterval: () => record('interval'),
		clearInterval: (id) => clear(id),
	};
}

/**
 * Load the browser bundle exactly the way the shell does and apply it.
 * @returns {Promise<object>} the loaded plugin plus everything it registered.
 */
async function loadBundle() {
	const appended = [];
	const timers = createTimers();
	const document = createDocument(appended);
	const fetchCalls = [];
	const fetch = async (url, init) => {
		fetchCalls.push({ url: String(url), init });
		return { ok: true, status: 200, json: async () => ({ ok: true }) };
	};
	const sandbox = {
		console,
		document,
		fetch,
		navigator: { language: 'zh-CN', userAgent: 'client-smoke', clipboard: undefined },
		location: { href: 'http://127.0.0.1:3080/', origin: 'http://127.0.0.1:3080', pathname: '/' },
		setTimeout: timers.setTimeout,
		clearTimeout: timers.clearTimeout,
		setInterval: timers.setInterval,
		clearInterval: timers.clearInterval,
		queueMicrotask: (fn) => fn(),
		URL,
		URLSearchParams,
		AbortController,
		AbortSignal,
		structuredClone,
		performance,
	};
	sandbox.window = {};
	Object.assign(sandbox.window, {
		document,
		fetch,
		location: sandbox.location,
		navigator: sandbox.navigator,
		setTimeout: timers.setTimeout,
		clearTimeout: timers.clearTimeout,
		setInterval: timers.setInterval,
		clearInterval: timers.clearInterval,
	});
	sandbox.self = sandbox.window;
	sandbox.globalThis = sandbox;
	let registration;
	sandbox.window.__ModuleLoader__ = {
		load(entry) {
			registration = entry;
		},
	};
	const context = vm.createContext(sandbox);
	vm.runInContext(source, context, { filename: 'lib/client.js' });
	if (!registration) throw new Error('the bundle never called window.__ModuleLoader__.load({ id, factory })');
	if (typeof registration.factory !== 'function') throw new Error('the registration has no factory function');

	const requires = [];
	const loaded = registration.factory((specifier) => {
		requires.push(specifier);
		if (specifier === 'react') return createReact();
		throw new Error(`the client bundle must not require ${specifier}`);
	});
	if (loaded === undefined || loaded === null || typeof loaded !== 'object') throw new Error('the factory returned no exports object');

	const log = { locale: [], slots: [], injected: [], effects: [], requires, fetchCalls };
	const dictionaries = {};
	/** A Cordis context that records what the plugin registered. */
	const makeContext = () => ({
		locale: {
			register(namespace, dictionary) {
				log.locale.push({ namespace, dictionary });
				dictionaries[namespace] = dictionary;
				return () => {
					delete dictionaries[namespace];
				};
			},
			bind(namespace) {
				// A real translator substitutes `{name}` itself; mirroring that here
				// keeps rendered copy identical to what the browser shows.
				return (key, params) => {
					const dictionary = dictionaries[namespace];
					const raw = dictionary && dictionary.zh && typeof dictionary.zh[key] === 'string' ? dictionary.zh[key] : key;
					if (!params) return raw;
					let out = raw;
					for (const name of Object.keys(params)) out = out.split(`{${name}}`).join(String(params[name]));
					return out;
				};
			},
		},
		effect(fn, label) {
			const dispose = fn();
			log.effects.push({ label, dispose });
			return dispose;
		},
		slots: {
			inject(name, callback) {
				log.injected.push(name);
				const effect = callback();
				const disposers = typeof effect === 'function' ? [effect] : Array.isArray(effect) ? effect : [];
				return () => {
					for (const dispose of disposers) dispose();
				};
			},
			register(definition, component) {
				log.slots.push({ definition, component });
				return () => {
					log.slots = log.slots.filter((entry) => entry.definition !== definition);
				};
			},
		},
	});
	const ctx = makeContext();
	loaded.apply(ctx);
	await flush();
	return { registration, exports: loaded, log, timers, appended, dictionaries, requires, fetchCalls, makeContext };
}

let bundle = null;
try {
	bundle = source === '' ? null : await loadBundle();
} catch (error) {
	loadError = error;
	process.stdout.write(`FAIL lib/client.js could not be loaded\n     ${String(error.stack ?? error.message).split('\n').slice(0, 8).join('\n     ')}\n`);
}

/**
 * The loaded bundle, or a failure that names the load error.
 * @returns {object} the loaded bundle.
 */
function bundleOrFail() {
	if (loadError) throw new Error(`lib/client.js did not load: ${loadError.message}`);
	assert.ok(bundle, 'lib/client.js did not load');
	return bundle;
}

/* ================================================================ */
/* sample payloads                                                   */
/* ================================================================ */

/** A healthy running gateway, exactly as docs/CONTRACT.md describes one. */
const RUNNING_STATE = {
	ok: true,
	gateway: {
		state: 'running',
		host: '127.0.0.1',
		port: 8787,
		url: 'http://127.0.0.1:8787/cua-mcp/mcp',
		healthUrl: 'http://127.0.0.1:8787/healthz',
		serverPath: 'cua-mcp',
		startedAt: 1700000000000,
		uptimeMs: 3723000,
		error: null,
		warnings: [],
		servers: [{ name: 'cua-mcp', url: 'http://127.0.0.1:8787/cua-mcp/mcp' }],
		keySet: true,
		keyHint: '…f3a1',
		supergateway: { version: '4.5.0', source: 'module' },
	},
	settings: {
		version: 1,
		serverName: 'cua-mcp',
		command: '/usr/bin/node',
		args: ['/usr/local/lib/node_modules/@deepseek-ai/dsh/lib/bin.js', '--profile', 'cua-mcp'],
		cwd: '',
		env: { DISPLAY: ':0' },
		host: '127.0.0.1',
		port: 8787,
		serverPath: 'cua-mcp',
		stateful: true,
		sessionTimeout: 600000,
		healthEndpoint: '/healthz',
		logLevel: 'info',
		logLimit: 200,
		cuaConsent: 'allow',
		autostart: false,
		allowInsecureRemote: false,
	},
	meta: {
		dshVersion: '0.4.0-rc.1',
		node: 'v22.22.1',
		platform: 'linux',
		dshHome: '/home/me/.dsh',
		dataDir: '/home/me/.dsh/remote-cua',
		defaults: {},
		tools: ['cua_get_api_reference', 'cua_run_code'],
	},
	logs: [
		{ at: 1700000000000, level: 'info', text: 'gateway starting' },
		{ at: 1700000001000, level: 'error', text: 'spawn failed: ENOENT' },
	],
};

/** A failed gateway on a public bind with no key: every banner fires at once. */
const BROKEN_STATE = {
	ok: true,
	gateway: {
		...RUNNING_STATE.gateway,
		state: 'error',
		host: '0.0.0.0',
		port: 0,
		url: '',
		healthUrl: '',
		startedAt: null,
		uptimeMs: null,
		keySet: false,
		keyHint: null,
		error: { code: 'exposed-without-key', message: '拒绝在 0.0.0.0 上无 API Key 启动' },
		warnings: [{ code: 'supergateway-missing', message: 'supergateway 未安装' }],
		servers: [],
	},
	settings: { ...RUNNING_STATE.settings, host: '0.0.0.0', port: 0, allowInsecureRemote: false },
	meta: { ...RUNNING_STATE.meta, tools: [] },
	logs: [],
};

/* ================================================================ */
/* runtime checks                                                    */
/* ================================================================ */

await check('the factory registers under the package name', () => {
	const loaded = bundleOrFail();
	assert.equal(loaded.registration.id, packageName, `__ModuleLoader__.load id must equal package.json name (${packageName})`);
});

await check('the module exports a plugin shape', () => {
	const loaded = bundleOrFail();
	assert.equal(loaded.exports.name, 'remote-cua-client', 'the exported name must be "remote-cua-client"');
	assert.deepEqual(Array.from(loaded.exports.inject), ['slots', 'locale'], 'inject must be exactly ["slots", "locale"]');
	assert.equal(typeof loaded.exports.apply, 'function', 'the module must export `apply`');
	assert.equal(typeof loaded.exports.__rcTest, 'object', 'the module must expose the __rcTest surface');
});

await check('the native plugin row config page is registered under the frozen key', () => {
	const loaded = bundleOrFail();
	assert.equal(patchRowId, 'dsh-remote-cua', 'cordis.patch.yml must declare exactly one row id');
	assert.deepEqual(Array.from(loaded.log.injected), ['plugins.row.config'], 'the client registers only the plugin row config page');
	assert.equal(loaded.log.slots.length, 1, `expected one slot registration, got ${loaded.log.slots.length}`);
	const entry = loaded.log.slots[0];
	assert.equal(entry.definition.name, 'plugins.row.config', 'the slot name must be "plugins.row.config"');
	assert.equal(entry.definition.key, `${packageName}#${patchRowId}`, 'the slot key must be <bundle>#<row id>');
	assert.equal(entry.definition.key, '@ds-hu/dsh-remote-cua#dsh-remote-cua', 'the slot key is frozen by docs/CONTRACT.md');
	assert.equal(entry.definition.locale, 'remoteCua', 'the row config page locale namespace must be "remoteCua"');
	assert.equal(typeof entry.component, 'function', 'the row config page needs a component');
	const api = loaded.exports.__rcTest;
	assert.equal(api.rowConfigKey ?? api.ROW_CONFIG_KEY, entry.definition.key, '__rcTest must expose the same key');
	assert.equal(api.SLOT_NAME, 'plugins.row.config', '__rcTest.SLOT_NAME drifted');
});

await check('one locale namespace carries zh and en dictionaries with identical keys', () => {
	const loaded = bundleOrFail();
	assert.equal(loaded.log.locale.length, 1, 'expected exactly one locale.register() call');
	const registration = loaded.log.locale[0];
	assert.equal(registration.namespace, 'remoteCua', 'the locale namespace must be "remoteCua"');
	const dictionary = registration.dictionary;
	assert.ok(dictionary && typeof dictionary === 'object', 'locale.register() got no dictionary');
	assert.ok(dictionary.zh && typeof dictionary.zh === 'object', 'the dictionary is missing the zh half');
	assert.ok(dictionary.en && typeof dictionary.en === 'object', 'the dictionary is missing the en half');
	const zhDictionary = plain(dictionary.zh);
	const enDictionary = plain(dictionary.en);
	const zhKeys = Object.keys(zhDictionary).sort();
	const enKeys = Object.keys(enDictionary).sort();
	assert.deepEqual(zhKeys, enKeys, 'zh and en dictionaries must carry the same keys');
	assert.ok(zhKeys.length >= 120, `the dictionary looks incomplete (${zhKeys.length} keys)`);
	for (const key of zhKeys) {
		assert.equal(typeof zhDictionary[key], 'string', `zh.${key} must be a string`);
		assert.equal(typeof enDictionary[key], 'string', `en.${key} must be a string`);
		assert.ok(zhDictionary[key].trim().length > 0, `zh.${key} is empty`);
		assert.ok(enDictionary[key].trim().length > 0, `en.${key} is empty`);
	}
	// The user's language is Chinese: zh is the primary dictionary, so the copy
	// assertions below pin zh and only spot-check en.
	assert.equal(zhDictionary['state.running'], '运行中', 'running copy drifted');
	assert.equal(zhDictionary['state.stopped'], '已停止', 'stopped copy drifted');
	assert.equal(zhDictionary['state.error'], '异常', 'error copy drifted');
	assert.equal(zhDictionary['action.start'], '启动', 'start copy drifted');
	assert.equal(zhDictionary['action.stop'], '停止', 'stop copy drifted');
	assert.equal(zhDictionary['action.restart'], '重启', 'restart copy drifted');
	assert.equal(zhDictionary['status.title'], '网关状态', 'status card title drifted');
	assert.equal(zhDictionary['probe.action'], '测试端点', 'probe action drifted');
	assert.equal(zhDictionary['clients.title'], '客户端配置', 'clients title drifted');
	assert.equal(zhDictionary['settings.title'], '网关设置', 'settings title drifted');
	assert.equal(zhDictionary['settings.save'], '保存设置', 'save copy drifted');
	assert.equal(zhDictionary['key.title'], 'API Key', 'key title drifted');
	assert.equal(zhDictionary['logs.title'], '网关日志', 'logs title drifted');
	assert.equal(zhDictionary['logs.empty'], '暂无日志。', 'logs empty copy drifted');
	assert.equal(zhDictionary['status.serversOne'], '已挂载服务', 'the singular servers label drifted');
	assert.equal(zhDictionary['status.serversMany'], '已挂载服务', 'the plural servers label drifted');
	assert.equal(enDictionary['status.serversOne'], 'Mounted server', 'en must have a true singular');
	assert.equal(enDictionary['status.serversMany'], 'Mounted servers', 'en must keep the plural');
	assert.ok(!zhDictionary['status.servers'] && !enDictionary['status.servers'], 'the unnumbered servers label must be gone');
	assert.ok(zhDictionary['clients.needsRunning'].length > 0, 'the stopped-gateway snippet reason must be translated');
	assert.ok(zhDictionary['page.footerHint'].includes('Streamable HTTP'), 'footer hint must name the transport');
	assert.equal(enDictionary['state.running'], 'Running', 'en running copy drifted');
	assert.equal(enDictionary['action.start'], 'Start', 'en start copy drifted');
	assert.ok(!enDictionary['logs.count'].includes('(s)'), 'en plural must not use the (s) hack');
	assert.equal(zhDictionary['logs.count'].includes('{count}'), true, 'zh log count must keep its placeholder');
});

await check('every locale key the bundle names exists in both dictionaries', () => {
	const dictionary = bundleOrFail().dictionaries.remoteCua;
	assert.ok(dictionary, 'the remoteCua dictionary was not registered');
	const zhKeys = new Set(Object.keys(plain(dictionary.zh)));
	const enKeys = new Set(Object.keys(plain(dictionary.en)));
	const named = new Set();
	for (const match of source.matchAll(/\bt\("([^"]+)"/gu)) named.add(match[1]);
	// Keys reached through the state/action/level maps are not `t("...")` calls,
	// so every dotted lowercase string literal must also be a dictionary key.
	// This is what catches a renamed key that only one code path still uses.
	for (const match of source.matchAll(/"([a-z][a-zA-Z0-9]*(?:\.[a-zA-Z0-9]+)+)"/gu)) {
		if (NON_LOCALE_DOTTED.has(match[1])) continue;
		named.add(match[1]);
	}
	const missingZh = [...named].filter((key) => !zhKeys.has(key));
	const missingEn = [...named].filter((key) => !enKeys.has(key));
	assert.deepEqual(missingZh, [], `zh is missing: ${missingZh.join(', ')}`);
	assert.deepEqual(missingEn, [], `en is missing: ${missingEn.join(', ')}`);
	assert.ok(named.size >= 120, `only ${named.size} locale keys are reachable from the bundle`);
});

await check('the stylesheet is mounted once and removed on dispose', () => {
	const loaded = bundleOrFail();
	const styles = loaded.appended.filter((node) => node.tagName === 'style');
	assert.equal(styles.length, 1, `apply() should mount exactly one <style>, found ${styles.length}`);
	assert.equal(styles[0].dataset.plugin, '@ds-hu/dsh-remote-cua', 'the style tag must carry data-plugin="@ds-hu/dsh-remote-cua"');
	assert.ok(styles[0].textContent.trim().length > 0, 'the mounted style tag is empty');
	assert.equal(styles[0].textContent.trim(), cssSource.trim(), 'the mounted stylesheet must equal lib/client.css');
});

await check('CSS mounting is idempotent and releasable', () => {
	const loaded = bundleOrFail();
	const api = loaded.exports.__rcTest;
	assert.equal(typeof api.mountCss, 'function', '__rcTest.mountCss is not exported');
	const disposers = [api.mountCss(), api.mountCss()];
	const styles = () => loaded.appended.filter((node) => node.tagName === 'style');
	assert.equal(styles().length, 1, `mountCss() must be idempotent, found ${styles().length} style tags`);
	disposers[0]();
	assert.equal(styles().length, 0, 'the stylesheet was not removed by its release function');
	disposers[1]();
	assert.equal(styles().length, 0, 'a second release must not throw or remove anything else');
	const remount = api.mountCss();
	assert.equal(styles().length, 1, 'mountCss() must mount again after disposal');
	remount();
	assert.equal(styles().length, 0, 'the remounted stylesheet was not removed');
	assert.equal(typeof api.disposeRuntime, 'function', '__rcTest.disposeRuntime is not exported');
	assert.doesNotThrow(() => {
		api.disposeRuntime();
		api.disposeRuntime();
	}, 'disposeRuntime must be idempotent');
});

await check('apply() is side-effect free and safe to run twice', () => {
	const loaded = bundleOrFail();
	assert.deepEqual(loaded.log.fetchCalls, [], 'apply() must not call the Host; the mounted page owns its poll');
	assert.deepEqual(loaded.requires, ['react'], 'the factory must require react exactly once');
	const intervals = loaded.timers.created.filter((timer) => timer.kind === 'interval');
	assert.deepEqual(intervals, [], 'apply() must not start an interval; the page effect owns polling');
	const styles = () => loaded.appended.filter((node) => node.tagName === 'style');
	const injectedBefore = loaded.log.injected.length;
	const slotsBefore = loaded.log.slots.length;
	const second = loaded.makeContext();
	assert.doesNotThrow(() => loaded.exports.apply(second), 'apply() must be safe to call twice');
	assert.equal(styles().length, 1, 'a second apply() must reuse the mounted stylesheet');
	assert.deepEqual(loaded.log.fetchCalls, [], 'a second apply() must not call the Host either');
	assert.equal(loaded.log.injected.length, injectedBefore + 1, 'a second apply() must inject the slot once');
	assert.equal(loaded.log.slots.length, slotsBefore + 1, 'a second apply() must register the row config page once');
	assert.equal(loaded.log.slots.length, 2, 'two applies against two contexts yield two registrations, never a duplicate pair');
});

await check('__rcTest exposes the pure helpers the panel is built from', () => {
	const api = bundleOrFail().exports.__rcTest;
	assert.equal(api.API_BASE, '/remote-cua/api', 'API_BASE drifted');
	assert.equal(api.NS, 'remoteCua', 'NS drifted');
	assert.equal(api.POLL_MS, 4000, 'the poll interval is frozen at 4 s');
	assert.equal(api.ROW_ID, 'dsh-remote-cua', 'the Loader row id drifted');
	assert.equal(api.PACKAGE_ID, packageName, 'the package id drifted');
	for (const name of ['stateWord', 'stateOf', 'allowedActions', 'isLoopbackHost', 'exposureOf', 'addressOf', 'formatDuration', 'formatClock', 'gatewayLibLabel', 'argsToText', 'textToArgs', 'envToRows', 'rowsToEnv', 'invalidEnvKeys', 'numberOrRaw', 'formFromSettings', 'settingsPatchFromForm', 'snippetText', 'clientsOf', 'stateSignatureOf', 'clientsSignatureOf', 'prunedNotice', 'probeResultOf', 'logsOf', 'logsNewestFirst', 'errorMessage', 'formatClock', 'seedState']) {
		assert.equal(typeof api[name], 'function', `__rcTest.${name} is not a function`);
	}
	for (const name of ['RemoteCuaConfigPage', 'RemoteCuaPage', 'StatusCard', 'ActionBar', 'ProbeCard', 'ClientsCard', 'SettingsCard', 'EnvEditor', 'KeyCard', 'LogsCard', 'Section', 'Banner', 'Switch', 'SwitchRow', 'TextField', 'TextAreaField', 'SelectField', 'CopyButton', 'StatusDot']) {
		assert.equal(typeof api[name], 'function', `__rcTest.${name} is not a component`);
	}
});

await check('the lifecycle gates follow docs/CONTRACT.md', () => {
	const api = bundleOrFail().exports.__rcTest;
	assert.deepEqual(plain(api.allowedActions('stopped')), { start: true, stop: false, restart: false }, 'a stopped gateway may only start');
	assert.deepEqual(plain(api.allowedActions('starting')), { start: false, stop: true, restart: false }, 'a starting gateway may only be stopped');
	assert.deepEqual(plain(api.allowedActions('running')), { start: false, stop: true, restart: true }, 'a running gateway may be stopped or restarted');
	assert.deepEqual(plain(api.allowedActions('stopping')), { start: false, stop: false, restart: false }, 'a stopping gateway accepts nothing');
	assert.deepEqual(plain(api.allowedActions('error')), { start: true, stop: false, restart: true }, 'an errored gateway may be started or restarted');
	assert.equal(api.stateOf({ state: 'running' }), 'running', 'a known state passes through');
	assert.equal(api.stateOf({ state: 'bogus' }), 'unknown', 'an unknown state token must not leak into the UI');
	assert.equal(api.stateOf(null), 'unknown', 'a missing gateway has no state');
	assert.equal(api.stateWord('running'), '运行中', 'stateWord must translate through the dictionary');
	assert.equal(api.stateWord('bogus'), '未知', 'an unknown state must render the fallback word');
});

await check('the exposure banner follows the Host rule', () => {
	const api = bundleOrFail().exports.__rcTest;
	assert.equal(api.isLoopbackHost('127.0.0.1'), true, '127.0.0.1 is loopback');
	assert.equal(api.isLoopbackHost('127.4.5.6'), true, 'the whole 127.0.0.0/8 block is loopback');
	assert.equal(api.isLoopbackHost('::1'), true, '::1 is loopback');
	assert.equal(api.isLoopbackHost('[::1]'), true, 'a bracketed ::1 is loopback');
	assert.equal(api.isLoopbackHost('localhost'), true, 'localhost is loopback');
	assert.equal(api.isLoopbackHost('0.0.0.0'), false, '0.0.0.0 leaves the machine');
	assert.equal(api.isLoopbackHost('192.168.1.9'), false, 'a LAN address leaves the machine');
	assert.equal(api.isLoopbackHost('::'), false, 'the IPv6 wildcard leaves the machine');
	const running = plain(api.exposureOf(RUNNING_STATE.gateway, RUNNING_STATE.settings));
	assert.equal(running.exposed, false, 'a loopback gateway with a key is not exposed');
	assert.equal(running.address, '127.0.0.1:8787', 'the exposure address must be host:port');
	const broken = plain(api.exposureOf(BROKEN_STATE.gateway, BROKEN_STATE.settings));
	assert.equal(broken.exposed, true, 'a public bind without a key must be reported');
	assert.equal(broken.keySet, false, 'the exposure report must read the key state');
	const allowed = plain(api.exposureOf(BROKEN_STATE.gateway, { ...BROKEN_STATE.settings, allowInsecureRemote: true }));
	assert.equal(allowed.exposed, true, 'allowInsecureRemote still exposes the endpoint');
	assert.equal(allowed.allowed, true, 'the explicit escape must be visible to the panel');
});

await check('the form round-trips the settings document', () => {
	const api = bundleOrFail().exports.__rcTest;
	const draft = plain(api.formFromSettings(RUNNING_STATE.settings));
	assert.equal(draft.port, '8787', 'numbers live in text inputs as strings');
	assert.equal(draft.argsText.split('\n').length, 3, 'one argument per line');
	assert.equal(draft.envRows.length, 1, 'the env object becomes rows');
	assert.equal(draft.envRows[0].key, 'DISPLAY', 'env row keys are preserved');
	assert.equal(draft.stateful, true, 'stateful must survive the round trip');
	const patch = plain(api.settingsPatchFromForm(draft));
	assert.equal(patch.port, 8787, 'the saved port must be a number');
	assert.deepEqual(patch.args, RUNNING_STATE.settings.args, 'the argument array must survive the round trip');
	assert.deepEqual(patch.env, RUNNING_STATE.settings.env, 'the env object must survive the round trip');
	assert.equal(patch.logLevel, 'info', 'the log level must survive the round trip');
	assert.equal(patch.cuaConsent, 'allow', 'the consent mode must survive the round trip');
	assert.equal(patch.sessionTimeout, 600000, 'the session timeout must be a number');
	for (const key of ['serverName', 'command', 'cwd', 'host', 'serverPath', 'healthEndpoint', 'args', 'env', 'port', 'stateful', 'sessionTimeout', 'logLevel', 'logLimit', 'cuaConsent', 'autostart', 'allowInsecureRemote']) {
		assert.ok(Object.prototype.hasOwnProperty.call(patch, key), `the settings patch is missing ${key}`);
	}
	const blank = plain(api.formFromSettings(null));
	assert.equal(blank.stateful, true, 'a missing settings file keeps the contract default');
	assert.equal(blank.logLevel, 'info', 'a missing settings file defaults to info');
	assert.equal(blank.cuaConsent, 'allow', 'a missing settings file must approve Computer Use consent, or the endpoint cannot use it');
	assert.equal(api.settingsPatchFromForm({ cuaConsent: 'approve' }).cuaConsent, 'allow', 'an unknown consent mode must fall back to allow');
	assert.deepEqual(plain(api.settingsPatchFromForm({ port: 'eighty' })).port, 'eighty', 'invalid numbers must reach the Host as text so it can reject them');
	assert.deepEqual(plain(api.settingsPatchFromForm({ logLevel: 'loud' })).logLevel, 'info', 'an unknown level must fall back to info');
	assert.equal(api.numberOrRaw(' 8787 '), 8787, 'numberOrRaw trims and parses');
	assert.equal(api.numberOrRaw(''), '', 'an empty number stays empty');
});

await check('arrays, env rows and snippets are normalised for the panel', () => {
	const api = bundleOrFail().exports.__rcTest;
	assert.equal(api.argsToText(['a', 'b c']), 'a\nb c', 'arguments render one per line and keep inner spaces');
	assert.deepEqual(Array.from(api.textToArgs('a\n\n  \nb c\n')), ['a', 'b c'], 'blank lines are dropped, not turned into empty arguments');
	assert.deepEqual(Array.from(api.textToArgs('')), [], 'an empty textarea is an empty argument array');
	const rows = api.envToRows({ A: '1', B: '2' });
	assert.equal(Array.from(rows).length, 2, 'each key becomes a row');
	assert.deepEqual(plain(api.rowsToEnv(Array.from(rows).concat([{ id: 'x', key: '  ', value: 'ignored' }]))), { A: '1', B: '2' }, 'a row with no name is a placeholder, not a variable');
	assert.deepEqual(plain(api.invalidEnvKeys([{ key: 'A=B', value: '' }, { key: 'OK', value: '' }, { key: '', value: '' }])), ['A=B'], 'invalid names must be reported, not silently dropped');
	assert.deepEqual(plain(api.rowsToEnv([{ key: 'A=B', value: 'x' }])), { 'A=B': 'x' }, 'an invalid name still reaches the Host so it can answer invalid-field');
	assert.equal(api.snippetText({ a: 1 }), '{\n  "a": 1\n}', 'object configs render as indented JSON');
	assert.equal(api.snippetText('key = 1'), 'key = 1', 'string configs pass through untouched');
	assert.equal(api.snippetText(null), '', 'a missing config renders nothing');
	const clients = plain(api.clientsOf({
		ok: true,
		clients: [
			{ id: 'generic', label: 'Generic', language: 'json', config: { mcpServers: {} } },
			{ id: 'codex', label: 'Codex', language: 'toml', config: 'key = 1' },
			{ id: 'claude-code', label: 'Claude Code', language: 'json', config: { mcpServers: {} } },
			{ id: 'weird', label: '', language: 'json', config: {} },
			'not-an-entry',
		],
	}));
	assert.deepEqual(clients.map((entry) => entry.id), ['claude-code', 'codex', 'generic', 'weird'], 'snippets must render in the contract order');
	assert.equal(clients[1].text, 'key = 1', 'the toml snippet keeps its text');
	assert.equal(clients[3].label, 'weird', 'an unlabelled snippet falls back to its id');
	const probe = plain(api.probeResultOf({ ok: true, probe: { ok: true, latencyMs: 12, tools: ['a', 7, 'b'], protocolVersion: '2025-06-18' } }));
	assert.equal(probe.ok, true, 'a good probe is ok');
	assert.equal(probe.latencyMs, 12, 'latency is carried through');
	assert.deepEqual(probe.tools, ['a', 'b'], 'non-string tool names are dropped');
	assert.equal(probe.protocolVersion, '2025-06-18', 'the negotiated version is carried through');
	const failedProbe = plain(api.probeResultOf({ ok: true, probe: { ok: false, error: 'timeout' } }));
	assert.equal(failedProbe.ok, false, 'a failed probe is not ok');
	assert.equal(failedProbe.error, 'timeout', 'a failed probe keeps its message');
	assert.deepEqual(plain(api.probeResultOf(null)), { ok: false, latencyMs: null, tools: [], protocolVersion: '', error: '' }, 'a missing probe block normalises to an empty result');
});

await check('durations, clocks and addresses read correctly', () => {
	const api = bundleOrFail().exports.__rcTest;
	assert.equal(api.formatDuration(900), '不到 1 秒', 'a sub-second uptime reads as "under a second"');
	assert.equal(api.formatDuration(65000), '1 分 5 秒', 'a minute-scale uptime reads as minutes and seconds');
	assert.equal(api.formatDuration(3723000), '1 小时 2 分', 'an hour-scale uptime stays at two units');
	assert.equal(api.formatDuration(90061000), '1 天 1 小时', 'a day-scale uptime stays readable');
	assert.equal(api.formatDuration(null), '不到 1 秒', 'a missing uptime must not print NaN');
	assert.equal(api.formatClock(1700000000000).length, 8, 'a log clock is HH:MM:SS wide');
	assert.equal(api.formatClock('later'), '', 'an unusable timestamp renders nothing');
	assert.equal(api.addressOf({ host: '127.0.0.1', port: 8787 }), '127.0.0.1:8787', 'a v4 address renders host:port');
	assert.equal(api.addressOf({ host: '::1', port: 8787 }), '[::1]:8787', 'a v6 address is bracketed');
	assert.equal(api.addressOf(null), '', 'a missing gateway has no address');
	assert.equal(api.gatewayLibLabel({ version: '4.5.0', source: 'module' }), '4.5.0 · 进程内模块', 'the library label names the version and source');
	assert.equal(api.gatewayLibLabel(null), '', 'a missing library renders nothing');
	assert.equal(api.logsNewestFirst([1, 2, 3]).join(','), '3,2,1', 'logs render newest first');
	assert.deepEqual(Array.from(api.logsOf({ logs: [{ at: 1, level: 'info', text: 'a' }, null] })).length, 1, 'malformed log entries are dropped');
	assert.equal(api.errorMessage(new Error('boom')), 'boom', 'a thrown message is displayable text');
	assert.equal(api.errorMessage(null), '未知错误', 'an empty failure falls back to translated text');
});

/* ================================================================ */
/* render checks: the plugin row's two views                          */
/* ================================================================ */

/**
 * Expand an element tree the way React would: function components are called
 * with their props, arrays are flattened and text nodes are collected.
 *
 * The fake React never renders, so this walk is what turns the returned tree
 * into the text a person would actually read — without it an assertion could
 * only see `{ type: StatusCard, props: ... }` and never the state word.
 * @param {any} node - element, array or primitive.
 * @param {{text: string[], elements: object[]}} found - accumulator.
 * @returns {void}
 */
function walkTree(node, found) {
	if (node === null || node === undefined || typeof node === 'boolean') return;
	if (Array.isArray(node)) {
		for (const child of node) walkTree(child, found);
		return;
	}
	if (typeof node === 'string' || typeof node === 'number') {
		found.text.push(String(node));
		return;
	}
	if (typeof node !== 'object') return;
	const props = node.props ?? {};
	if (typeof node.type === 'function') {
		walkTree(node.type(props), found);
		return;
	}
	found.elements.push({ type: String(node.type), props });
	walkTree(props.children, found);
}

/**
 * Render one `__rcTest` component against a seeded shared state.
 * @param {string} name - `__rcTest` component name.
 * @param {any} payload - `GET /state` payload to seed, or null.
 * @param {any} [props] - slot owner props to pass to the component.
 * @returns {{tree: any, text: string, elements: object[], serialized: string}} the expanded render.
 */
function render(name, payload, props) {
	const api = bundleOrFail().exports.__rcTest;
	api.seedState(payload);
	const tree = api[name](props);
	const found = { text: [], elements: [] };
	walkTree(tree, found);
	return {
		tree,
		text: found.text.join(' '),
		elements: found.elements,
		serialized: JSON.stringify(found.elements),
	};
}

/**
 * Count rendered elements matching a predicate.
 * @param {object[]} elements - expanded elements.
 * @param {(element: object) => boolean} predicate - matcher.
 * @returns {number} the count.
 */
function countOf(elements, predicate) {
	return elements.filter(predicate).length;
}

/**
 * Find the first rendered element carrying a `data-testid`.
 * @param {object[]} elements - expanded elements.
 * @param {string} testId - the id to look for.
 * @returns {object|undefined} the element.
 */
function byTestId(elements, testId) {
	return elements.find((element) => element.props['data-testid'] === testId);
}

await check('the page is the only surface the row can show', () => {
	const api = bundleOrFail().exports.__rcTest;
	assert.equal(api.SummaryLine, undefined, 'the summary view must be gone: the row renders its locale description instead');
	const entry = api.RemoteCuaConfigPage({ view: 'summary' });
	assert.equal(entry.type, api.RemoteCuaPage, 'every view the slot owner asks for must render the console');
	assert.equal(api.RemoteCuaConfigPage({ view: 'page' }).type, api.RemoteCuaPage, 'the page view still renders the console');
	const rendered = render('RemoteCuaConfigPage', RUNNING_STATE, { view: 'summary' });
	assert.equal(byTestId(rendered.elements, 'rc-summary'), undefined, 'no collapsed line may render any more');
	assert.ok(byTestId(rendered.elements, 'rc-status'), 'the status card is what answers "is it up?" now');
});

await check('a non-loopback bind is left to the Host to judge', () => {
	const api = bundleOrFail().exports.__rcTest;
	const publicBind = { ...RUNNING_STATE.settings, host: '0.0.0.0' };
	const keyed = render('RemoteCuaPage', { ...RUNNING_STATE, settings: publicBind, gateway: { ...RUNNING_STATE.gateway, keySet: true } });
	const save = byTestId(keyed.elements, 'rc-settings-save');
	assert.equal(save?.props.disabled, false, 'Save must stay enabled for 0.0.0.0 when a key is set: only the Host may refuse');
	const keyless = render('RemoteCuaPage', {
		...RUNNING_STATE,
		settings: publicBind,
		gateway: { ...RUNNING_STATE.gateway, host: '0.0.0.0', keySet: false },
	});
	assert.equal(
		byTestId(keyless.elements, 'rc-settings-save')?.props.disabled, false,
		'Save must stay enabled for 0.0.0.0 without a key too: the page must never pre-block a bind the server accepts',
	);
	assert.ok(byTestId(keyless.elements, 'rc-exposure'), 'the keyless public bind must still warn that the endpoint is exposed');
	const draft = api.formFromSettings(publicBind);
	assert.equal(draft.host, '0.0.0.0', 'the form must carry the non-loopback host through unchanged');
	assert.equal(api.settingsPatchFromForm(draft).host, '0.0.0.0', 'the patch must submit the non-loopback host, not rewrite it');
});

await check('a mutation result lands where the control is', () => {
	const api = bundleOrFail().exports.__rcTest;
	// 1. A message region takes focus, so a result scrolls itself into view.
	const focused = api.Banner({ kind: 'error', text: 'x', focusable: true });
	assert.equal(focused.props.tabIndex, -1, 'a focusable message must be programmatically focusable');
	assert.equal(focused.props.role, 'alert', 'an error message must still interrupt');
	assert.notEqual(focused.props.ref, undefined, 'focus needs a ref to the node');
	const passive = api.Banner({ kind: 'ok', text: 'x' });
	assert.equal(passive.props.tabIndex, undefined, 'an ordinary banner must stay out of the tab order');
	const ok = api.Banner({ kind: 'ok', text: 'x', focusable: true });
	assert.equal(ok.props.role, 'status', 'a success message is a polite status even when it takes focus');

	// 2. A settings result renders inside the settings card, next to Save.
	const rendered = render('SettingsCard', RUNNING_STATE, {
		draft: api.formFromSettings(RUNNING_STATE.settings),
		busy: '',
		dirty: false,
		restartRequired: true,
		disabled: false,
		notice: { kind: 'ok', message: '已经保存' },
		onDismissNotice: () => {},
		onChange: () => {},
		onSave: () => {},
		onLoadDefaults: () => {},
		onRestart: () => {},
	});
	assert.ok(byTestId(rendered.elements, 'rc-settings'), 'the card itself must render');
	const notice = byTestId(rendered.elements, 'rc-settings-notice');
	assert.ok(notice, 'a settings result must render inside the settings card');
	assert.equal(notice.props.tabIndex, -1, 'the settings result must focus itself into view');
	assert.ok(rendered.text.includes('已经保存'), 'the settings result must be the message it was given');
	assert.ok(
		countOf(rendered.elements, (element) => element.props.className === 'rc-bannerDismiss') >= 1,
		'a settings result must be dismissable like a page-level one',
	);

	// 3. It sits above the first field, and so does the restart notice.
	const order = rendered.elements.map((element) => element.props.className);
	const noticeAt = order.indexOf('rc-banner');
	const gridAt = order.indexOf('rc-formGrid');
	assert.ok(noticeAt >= 0 && gridAt > noticeAt, 'the result must precede the form grid, not trail it');
	const restart = byTestId(rendered.elements, 'rc-restart-required');
	assert.ok(restart, 'a pending restart must be announced inside the card');
	const restartAt = rendered.elements.indexOf(restart);
	assert.ok(restartAt < gridAt, 'the restart notice must sit above the first field, not after the last');
	const headings = rendered.elements.filter((element) => element.type === 'h2').length;
	assert.ok(headings >= 1, 'the card is an h2 section under the host page title');

	// 4. Both message regions take focus, and a settings answer is printed once.
	assert.ok(/testId: "rc-notice",[\s\S]{0,120}?focusable: true/u.test(source), 'the page-level result must be focusable too');
	assert.ok(/testId: "rc-settings-notice",[\s\S]{0,120}?focusable: true/u.test(source), 'the settings result must be focusable');
	const saveBlock = source.slice(source.indexOf('const saveSettings = () => {'), source.indexOf('const loadDefaults = () => {'));
	assert.ok(saveBlock.includes('setSettingsNotice('), 'a settings answer must land in the settings card');
	assert.equal(saveBlock.includes('setNotice('), false, 'a settings answer must not also render at page level');
	const defaultsBlock = source.slice(source.indexOf('const loadDefaults = () => {'), source.indexOf('// The key routes answer'));
	assert.ok(defaultsBlock.includes('setSettingsNotice('), 'a defaults answer must land in the settings card');
	assert.equal(defaultsBlock.includes('setNotice('), false, 'a defaults answer must not also render at page level');
});

await check('client snippets need a running gateway and a matching signature', () => {
	const api = bundleOrFail().exports.__rcTest;
	const props = { busy: '', keySet: true, onLoad: () => {} };

	const stopped = { text: [], elements: [] };
	walkTree(api.ClientsCard({ ...props, running: false, clients: null }), stopped);
	assert.ok(byTestId(stopped.elements, 'rc-clients-stopped'), 'a stopped gateway must say why there is no snippet');
	assert.equal(byTestId(stopped.elements, 'rc-clients-load')?.props.disabled, true, 'generation must be refused while stopped');
	assert.equal(stopped.elements.some((element) => element.props.className === 'rc-codeBlock'), false, 'no snippet may render while stopped');

	const idle = { text: [], elements: [] };
	walkTree(api.ClientsCard({ ...props, running: true, clients: null }), idle);
	assert.equal(byTestId(idle.elements, 'rc-clients-load')?.props.disabled, false, 'a running gateway may generate snippets');

	const ready = { text: [], elements: [] };
	walkTree(api.ClientsCard({
		...props,
		running: true,
		clients: { status: 'ready', signature: 'sig', list: [{ id: 'codex', label: 'Codex', language: 'toml', text: 'toml' }], error: null },
	}), ready);
	assert.ok(ready.elements.some((element) => element.props.className === 'rc-codeBlock'), 'a fresh list must render');
	assert.ok(byTestId(ready.elements, 'rc-copy-client-codex'), 'a fresh list must offer Copy');

	// The signature tracks every input a snippet is built from.
	const base = api.clientsSignatureOf(RUNNING_STATE, 0);
	assert.notEqual(base, '', 'a ready state must have a signature');
	assert.equal(api.clientsSignatureOf(RUNNING_STATE, 0), base, 'the same state must sign the same way');
	assert.notEqual(api.clientsSignatureOf(RUNNING_STATE, 1), base, 'a regenerated key must invalidate a snippet');
	const moved = (patch) => api.clientsSignatureOf({ ...RUNNING_STATE, ...patch }, 0);
	assert.notEqual(moved({ gateway: { ...RUNNING_STATE.gateway, url: 'http://127.0.0.1:9999/cua-mcp/mcp' } }), base, 'a moved endpoint must invalidate a snippet');
	assert.notEqual(moved({ settings: { ...RUNNING_STATE.settings, serverName: 'other' } }), base, 'a renamed server must invalidate a snippet');
	assert.notEqual(moved({ settings: { ...RUNNING_STATE.settings, host: '0.0.0.0' } }), base, 'a re-bound host must invalidate a snippet');
	assert.notEqual(moved({ settings: { ...RUNNING_STATE.settings, port: 9000 } }), base, 'a different port must invalidate a snippet');
	assert.notEqual(moved({ gateway: { ...RUNNING_STATE.gateway, keyHint: '…0000' } }), base, 'a changed key hint must invalidate a snippet');
	assert.equal(api.clientsSignatureOf(null, 0), '', 'no data means no signature, so nothing can match it');

	// A stale cache never renders: the page passes null unless the signatures agree.
	const stale = render('RemoteCuaPage', RUNNING_STATE);
	assert.equal(stale.elements.some((element) => element.props.className === 'rc-codeBlock'), false, 'nothing was generated, so nothing may render');
});

await check('a success message retires when its subject moves on', () => {
	const api = bundleOrFail().exports.__rcTest;
	const live = api.stateSignatureOf(RUNNING_STATE);
	assert.notEqual(live, '', 'a ready state must have a signature');
	assert.notEqual(live, api.stateSignatureOf({ ...RUNNING_STATE, gateway: { ...RUNNING_STATE.gateway, state: 'stopped' } }), 'the state word is part of the signature');
	assert.notEqual(live, api.stateSignatureOf({ ...RUNNING_STATE, gateway: { ...RUNNING_STATE.gateway, url: 'http://127.0.0.1:9999/x' } }), 'the endpoint is part of the signature');
	assert.equal(api.stateSignatureOf(null), '', 'no data means no signature');

	const ok = { kind: 'ok', message: '网关已启动。', signature: live };
	assert.equal(api.prunedNotice(ok, live), ok, 'a success message about the current state must survive');
	assert.equal(api.prunedNotice(ok, 'stopped|'), null, 'a success message must not outlive the state it describes');
	assert.equal(api.prunedNotice(null, live), null, 'no message stays no message');
	const failure = { kind: 'error', message: '失败', signature: live };
	assert.equal(api.prunedNotice(failure, 'stopped|'), failure, 'an error must stay until it is dismissed');
	const settingsResult = { kind: 'ok', message: '已经保存' };
	assert.equal(api.prunedNotice(settingsResult, 'stopped|'), settingsResult, 'a settings result lives in its own card and is never pruned behind it');
});

await check('the servers row counts what it lists', () => {
	const one = render('RemoteCuaPage', { ...RUNNING_STATE, gateway: { ...RUNNING_STATE.gateway, servers: [{ name: 'cua-mcp', url: 'http://127.0.0.1:8787/cua-mcp' }] } });
	assert.ok(one.text.includes('已挂载服务'), 'the mounted server row must render');
	const many = render('RemoteCuaPage', { ...RUNNING_STATE, gateway: { ...RUNNING_STATE.gateway, servers: [{ name: 'a' }, { name: 'b' }] } });
	assert.ok(many.text.includes('已挂载服务'), 'two mounted servers must render the plural label');
	const api = bundleOrFail().exports.__rcTest;
	const dictionary = plain(bundleOrFail().dictionaries.remoteCua.en);
	assert.equal(dictionary['status.serversOne'], 'Mounted server', 'en needs a real singular');
	assert.equal(dictionary['status.serversMany'], 'Mounted servers', 'en needs a real plural');
	let singular = null;
	const restore = api.setTestRuntime((key) => (typeof dictionary[key] === 'string' ? dictionary[key] : key));
	try {
		singular = render('RemoteCuaPage', { ...RUNNING_STATE, gateway: { ...RUNNING_STATE.gateway, servers: [{ name: 'cua-mcp' }] } });
	} finally {
		restore();
	}
	assert.ok(singular.text.includes('Mounted server'), 'one server must read as singular in English');
	assert.ok(!singular.text.includes('Mounted servers'), 'one server must never read as "Mounted servers"');
});

await check('the page renders the whole console for a running gateway', () => {
	const rendered = render('RemoteCuaPage', RUNNING_STATE);
	const text = rendered.text + rendered.serialized;
	for (const expected of [
		'网关状态',
		'运行中',
		'127.0.0.1:8787',
		'http://127.0.0.1:8787/cua-mcp/mcp',
		'http://127.0.0.1:8787/healthz',
		'1 小时 2 分',
		'4.5.0 · 进程内模块',
		'测试端点',
		'启动',
		'停止',
		'重启',
		'客户端配置',
		'网关设置',
		'保存设置',
		'载入默认值',
		'API Key',
		'已设置（…f3a1）',
		'网关日志',
		'2 条',
		'DISPLAY',
		'有状态会话',
		'随 Host 启动',
		'允许不安全的远程访问',
		'/usr/bin/node',
	]) {
		assert.ok(text.includes(expected), `the console is missing ${JSON.stringify(expected)}`);
	}
	assert.ok(!text.includes('undefined'), 'the console must not print undefined');
	assert.ok(!text.includes('NaN'), 'the console must not print NaN');
	assert.equal(byTestId(rendered.elements, 'rc-exposure'), undefined, 'a loopback gateway with a key must not show the exposure banner');
	assert.equal(countOf(rendered.elements, (element) => element.props.role === 'switch'), 3, 'the form must expose three real switches');
	assert.ok(countOf(rendered.elements, (element) => element.type === 'button' && element.props.type === 'button') >= 10, 'every control must be a real type=button button');
	assert.equal(byTestId(rendered.elements, 'rc-state-word')?.props['aria-live'], undefined, 'the live region belongs to the row around the state word');
	assert.equal(byTestId(rendered.elements, 'rc-status-error'), undefined, 'a healthy gateway must not render an error block');
	assert.equal(byTestId(rendered.elements, 'rc-copy-url')?.type, 'button', 'the endpoint must offer a copy button');
	assert.ok(rendered.text.includes('启动') && rendered.text.includes('停止') && rendered.text.includes('重启'), 'all three lifecycle actions must render');
	assert.equal(byTestId(rendered.elements, 'rc-action-start')?.props.disabled, true, 'a running gateway cannot be started again');
	assert.equal(byTestId(rendered.elements, 'rc-action-restart')?.props.disabled, false, 'a running gateway can be restarted');
	const logs = byTestId(rendered.elements, 'rc-log-list');
	assert.ok(logs, 'the log ring must render');
	const logOrder = rendered.text.indexOf('spawn failed: ENOENT') < rendered.text.indexOf('gateway starting');
	assert.equal(logOrder, true, 'logs must render newest first');
	assert.equal(countOf(rendered.elements, (element) => element.type === 'h1'), 0, 'the embedded page must not add a second h1 to the panel');
	assert.ok(countOf(rendered.elements, (element) => element.type === 'h2') >= 6, 'every card must be an h2 section under the host title');
	assert.equal(countOf(rendered.elements, (element) => element.type === 'h3'), 0, 'the page must not skip a heading level');
	assert.equal(rendered.elements.some((element) => element.props.className === 'rc-head'), false, 'the page must not repeat the head the host already renders');
	assert.ok(!rendered.text.includes('远程 Computer Use'), 'the page must not echo the plugin title the host prints above it');
});

await check('the page never renders the API key unless it was revealed', () => {
	const rendered = render('RemoteCuaPage', RUNNING_STATE);
	assert.equal(byTestId(rendered.elements, 'rc-key-value'), undefined, 'no reveal was requested, so no key value may render');
	const api = bundleOrFail().exports.__rcTest;
	const withKey = api.KeyCard({ gateway: RUNNING_STATE.gateway, revealed: { value: 'cua-secret-value' }, busy: '', onGenerate: () => {}, onReveal: () => {}, onClear: () => {} });
	const text = JSON.stringify(withKey);
	assert.ok(text.includes('cua-secret-value'), 'an explicit reveal must show the key');
});

await check('generating a key sends a JSON body the Host can read', async () => {
	// The regression this pins: pressing Generate sent `PUT /key` with neither a
	// body nor a media type, and the Host refused it with 415 before it read a
	// byte. Both sides were wrong, so the request itself is what gets asserted.
	const loaded = bundleOrFail();
	// Recorded calls are evidence other checks also read, so this one leaves the
	// recorder exactly as it found it.
	const before = loaded.fetchCalls.length;
	const rendered = render('RemoteCuaPage', RUNNING_STATE);
	const button = byTestId(rendered.elements, 'rc-key-generate');
	assert.ok(button, 'the key card must offer its generate control');
	assert.equal(typeof button.props.onClick, 'function', 'the generate control must be clickable');
	button.props.onClick();
	await flush();
	const write = loaded.fetchCalls.find(
		(entry, index) => index >= before && entry.init && entry.init.method === 'PUT' && entry.url.endsWith('/key'),
	);
	assert.ok(write, 'pressing generate must write the key route');
	assert.equal(
		write.init.headers['Content-Type'],
		'application/json',
		'a write with a body must declare its media type instead of relying on the Host',
	);
	assert.equal(write.init.body, '{}', 'generating a key must send an empty JSON object, not an absent body');
	loaded.fetchCalls.length = before;
});

await check('the page surfaces errors, warnings and the insecure bind banner', () => {
	const rendered = render('RemoteCuaPage', BROKEN_STATE);
	const text = rendered.text + rendered.serialized;
	assert.ok(text.includes('异常'), 'an errored gateway must show the error state word');
	assert.ok(text.includes('拒绝在 0.0.0.0 上无 API Key 启动'), 'the gateway error message must be visible');
	assert.ok(text.includes('exposed-without-key'), 'the stable error code must be visible');
	assert.ok(text.includes('supergateway 未安装'), 'gateway.warnings must render as banners');
	assert.ok(byTestId(rendered.elements, 'rc-exposure'), 'a public bind without a key must show the insecure banner');
	assert.ok(byTestId(rendered.elements, 'rc-warning-0'), 'a gateway warning must render as its own banner');
	assert.ok(text.includes('0.0.0.0'), 'the insecure banner must name the address');
	assert.ok(
		rendered.elements.some((element) => element.props.className === 'rc-bannerTitle' && element.type === 'span'),
		'the insecure banner must lead with a title instead of gluing title and body together',
	);
	assert.equal(byTestId(rendered.elements, 'rc-restart-banner'), undefined, 'no restart was requested, so no restart banner may render');
	assert.ok(text.includes('暂无日志。'), 'an empty log ring must show its empty state');
	assert.ok(text.includes('未设置'), 'a keyless gateway must say the key is unset');
	assert.equal(byTestId(rendered.elements, 'rc-action-start')?.props.disabled, false, 'an errored gateway offers Start as a way out');
	assert.equal(byTestId(rendered.elements, 'rc-copy-url'), undefined, 'a stopped gateway has no endpoint URL to copy');
});

await check('a save that needs a restart offers the action', () => {
	const api = bundleOrFail().exports.__rcTest;
	const draft = api.formFromSettings(RUNNING_STATE.settings);
	const tree = api.SettingsCard({
		draft,
		busy: '',
		dirty: true,
		restartRequired: true,
		disabled: false,
		onChange: () => {},
		onSave: () => {},
		onLoadDefaults: () => {},
		onRestart: () => {},
	});
	const found = { text: [], elements: [] };
	walkTree(tree, found);
	const text = found.text.join(' ');
	assert.ok(byTestId(found.elements, 'rc-restart-required'), 'the form must say a restart is needed');
	assert.ok(byTestId(found.elements, 'rc-settings-restart'), 'the form must offer the restart action');
	assert.ok(text.includes('网关仍在使用旧设置'), 'the restart notice must explain why the change is not live yet');
	assert.ok(text.includes('有未保存的修改'), 'the form must flag the draft as unsaved');
	assert.equal(byTestId(found.elements, 'rc-settings-save')?.props.disabled, false, 'Save must stay reachable while a draft is pending');
});

await check('the settings form offers the consent mode and spells out what it means', () => {
	const api = bundleOrFail().exports.__rcTest;
	const base = api.formFromSettings(RUNNING_STATE.settings);
	const treeWith = (cuaConsent) => {
		const found = { text: [], elements: [] };
		walkTree(api.SettingsCard({
			draft: { ...base, cuaConsent },
			busy: '',
			dirty: false,
			restartRequired: false,
			disabled: false,
			onChange: () => {},
			onSave: () => {},
			onLoadDefaults: () => {},
			onRestart: () => {},
		}), found);
		return found;
	};
	const allow = treeWith('allow');
	const select = byTestId(allow.elements, 'rc-cua-consent');
	assert.ok(select, 'the form must expose the Computer Use consent mode');
	assert.equal(select.type, 'select', 'the mode is a fixed set of choices, so it is a select');
	assert.equal(select.props.value, 'allow', 'the form must show the mode the Host is actually using');
	const modes = allow.elements.filter((element) => element.type === 'option').map((element) => element.props.value);
	assert.ok(modes.includes('allow') && modes.includes('elicit'), 'both consent modes must be offered');
	const allowText = allow.text.join(' ');
	assert.ok(allowText.includes('自动允许'), 'the allow choice must be named in the dictionaries');
	assert.ok(allowText.includes('操作桌面'), 'the hint must say that the endpoint can operate the desktop');

	const elicit = treeWith('elicit');
	assert.equal(byTestId(elicit.elements, 'rc-cua-consent').props.value, 'elicit', 'the chosen mode must be the one shown');
	assert.ok(
		elicit.text.join(' ').includes('表单确认'),
		'choosing elicit must say, before saving, that a client without approval forms will be refused',
	);
});

await check('the copy control refuses to copy nothing', () => {
	const api = bundleOrFail().exports.__rcTest;
	const empty = api.CopyButton({ text: '', label: 'x' });
	assert.equal(empty.props.disabled, true, 'a copy button with no text must be disabled');
	const ready = api.CopyButton({ text: 'abc', label: 'x' });
	assert.equal(ready.props.disabled, false, 'a copy button with text must be enabled');
	assert.equal(ready.props.type, 'button', 'the copy control must be a real button');
	assert.ok(String(ready.props['aria-label']).includes('abc') === false, 'the aria label describes the thing, not the text');
});

await check('the restart notice survives a reload', () => {
	const stale = render('RemoteCuaPage', { ...RUNNING_STATE, restartRequired: true });
	assert.ok(byTestId(stale.elements, 'rc-restart-required'), 'a Host that reports restartRequired must raise the notice after a reload');
	assert.ok(byTestId(stale.elements, 'rc-settings-restart'), 'the restart action must stay reachable');
	const settled = render('RemoteCuaPage', RUNNING_STATE);
	assert.equal(byTestId(settled.elements, 'rc-restart-required'), undefined, 'a settled gateway must not show the notice');
});

await check('the translator swap renders the English copy', () => {
	const api = bundleOrFail().exports.__rcTest;
	const dictionary = plain(bundleOrFail().dictionaries.remoteCua.en);
	const restore = api.setTestRuntime((key, params) => {
		const raw = typeof dictionary[key] === 'string' ? dictionary[key] : key;
		if (!params) return raw;
		let out = raw;
		for (const name of Object.keys(params)) out = out.split(`{${name}}`).join(String(params[name]));
		return out;
	});
	let english;
	try {
		english = render('RemoteCuaPage', RUNNING_STATE);
	} finally {
		restore();
	}
	assert.ok(english.text.includes('Gateway status'), 'the English page must use the en dictionary');
	assert.ok(english.text.includes('Running'), 'the English page must translate the state word');
	assert.ok(!english.text.includes('运行中'), 'the English page must not fall back to zh');
	const chinese = render('RemoteCuaPage', RUNNING_STATE);
	assert.ok(chinese.text.includes('网关状态'), 'restoring the translator must bring the zh copy back');
});

await check('the page renders a loading skeleton before the first answer', () => {
	const rendered = render('RemoteCuaPage', null);
	assert.ok(byTestId(rendered.elements, 'rc-loading'), 'an unanswered panel must render the skeleton');
	assert.ok(rendered.text.includes('正在读取网关状态'), 'the skeleton must say it is reading');
	assert.equal(byTestId(rendered.elements, 'rc-status'), undefined, 'no status card may render before the state arrives');
	assert.ok(!rendered.text.includes('undefined'), 'the skeleton must not print undefined');
});

await check('rendering the views starts no timer and makes no request', () => {
	const loaded = bundleOrFail();
	assert.deepEqual(loaded.log.fetchCalls, [], 'rendering must not call the Host');
	const timers = loaded.timers.created.filter((timer) => timer.kind === 'interval');
	assert.deepEqual(timers, [], 'rendering outside a real mount must not start a poll');
});

await check('the stylesheet covers the narrow layout', () => {
	assert.ok(/@media \(max-width:560px\)/u.test(cssSource), 'the stylesheet must adapt below 560px');
	assert.ok(/\.rc-pane\{[^}]*max-width:920px/u.test(cssSource), 'the console pane must cap its width');
	assert.ok(/\.rc-formGrid\{[^}]*grid-template-columns:repeat\(auto-fit,minmax\(200px,1fr\)\)/u.test(cssSource), 'the form must reflow to one column');
	assert.ok(/\.rc-kvRow\{[^}]*min-height:28px/u.test(cssSource), 'status rows must share one height whether or not they carry a copy button');
	assert.ok(/\.rc-kvRow\{[^}]*align-items:center/u.test(cssSource), 'the row value must stay centred against its label');
	assert.ok(/\.rc-codeBlock\{[^}]*overflow-wrap:anywhere/u.test(cssSource), 'snippets must wrap rather than push the page wide');
	assert.ok(/\.rc-logs\{[^}]*max-height:260px/u.test(cssSource), 'the log ring must scroll inside itself');
});

await check('the dictionaries carry no dead keys', () => {
	const dictionary = plain(bundleOrFail().dictionaries.remoteCua.zh);
	const zhStart = source.indexOf('const zh = {');
	const cssStart = source.indexOf('const CSS = `');
	assert.ok(zhStart > 0 && cssStart > zhStart, 'could not locate the dictionary and stylesheet blocks');
	const codeOnly = source.slice(0, zhStart) + source.slice(cssStart);
	const dead = Object.keys(dictionary).filter((key) => !codeOnly.includes(`"${key}"`));
	assert.deepEqual(dead, [], `these keys are translated but never rendered: ${dead.join(', ')}`);
});

/* ================================================================ */

if (failures.length > 0) {
	process.stderr.write(`\n${failures.length} client check(s) failed\n`);
	process.exitCode = 1;
} else {
	process.stdout.write('\nclient-smoke: all checks passed\n');
}

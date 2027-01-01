/**
 * The real Harness the e2e suite boots: its throwaway home, its profile, its
 * process, and the authenticated HTTP handle both proofs use.
 *
 * Everything here is deliberately explicit rather than clever. The profile is a
 * small `package.json` plus the empty root config, because that is exactly what
 * `@deepseek-ai/dsh-app-boot` reads: `dsh.profile.bundles` composes the patch
 * layers, and the bundles it names are resolved from the installation first and
 * from the profile's own `node_modules` second — which is why `dsh-base` and
 * `dsh-web-app` need no install while this package does.
 *
 * @module test/e2e/harness
 */

import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** How long a freshly spawned Harness may take to print its serving URL. */
const URL_TIMEOUT_MS = 240_000;

/** How long a SIGTERM gets before the process is killed outright. */
const STOP_TIMEOUT_MS = 20_000;

/** Keep the in-memory log bounded; the full log is on disk. */
const LOG_MEMORY_LIMIT = 2_000_000;

/**
 * Wait for a condition, polling.
 * @param {() => (boolean|Promise<boolean>)} check - the condition.
 * @param {{ timeoutMs?: number, intervalMs?: number, label: string }} options - bounds and description.
 * @returns {Promise<void>} resolves when the condition held.
 */
export async function waitFor(check, { timeoutMs = 30_000, intervalMs = 250, label }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`);
    await new Promise((resolve) => {
      setTimeout(resolve, intervalMs);
    });
  }
}

/**
 * The canonical files of a throwaway profile.
 * @param {string} home - the Harness home.
 * @param {string} name - the profile name.
 * @returns {{ dir: string, manifest: string, root: string }} their paths.
 */
export function profileFiles(home, name) {
  const dir = join(home, 'profiles', name);
  return { dir, manifest: join(dir, 'package.json'), root: join(dir, 'cordis.yml') };
}

/**
 * Write the profile manifest and its root config.
 *
 * `cordis.yml` is the empty entry list every composition patches over; the
 * Loader needs a real include root to anchor the profile directory. Both files
 * are written unconditionally so a rerun starts from a known state.
 * @param {{ home: string, name: string, tarball: string, bundles?: string[] }} options - what to write.
 * @returns {{ dir: string, manifest: string, root: string }} their paths.
 */
export function writeProfile({ home, name, tarball, bundles }) {
  const files = profileFiles(home, name);
  mkdirSync(files.dir, { recursive: true });
  const manifest = {
    name: `dsh-profile-${name}`,
    private: true,
    dsh: {
      profile: {
        bundles: bundles ?? ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@ds-hu/dsh-remote-cua'],
      },
    },
    dependencies: { '@ds-hu/dsh-remote-cua': `file:${tarball}` },
  };
  writeFileSync(files.manifest, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  writeFileSync(files.root, '[]\n', 'utf8');
  return files;
}

/**
 * Install the profile's dependencies.
 *
 * npm is used rather than pnpm because the profile only needs a flat
 * `node_modules` that contains this package: DSH resolves every other bundle
 * from the installation.
 * @param {string} dir - the profile directory.
 * @returns {Promise<void>} resolves once installed.
 */
export async function installProfile(dir) {
  await new Promise((resolve, reject) => {
    const child = spawn('npm', ['install', '--no-audit', '--no-fund', '--loglevel=error'], {
      cwd: dir,
      stdio: 'inherit',
      env: process.env,
    });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`npm install in ${dir} failed (code=${String(code)}, signal=${String(signal)})`));
    });
  });
}

/**
 * Boot `dsh --profile <name>` with no browser and a system-chosen port.
 *
 * `--port 0` removes the race a pre-picked port would bring; the serving URL is
 * read back from the launch line instead. `--no-open` keeps CI from looking for
 * a browser, and the trailing positional (`web`) is deliberately not passed:
 * with an explicit `--profile`, a bare `web` would reach the app as an argument.
 * @param {{ binPath: string, home: string, name: string, logPath: string }} options - what to boot.
 * @returns {Promise<{ url: string, cookie: string, log: () => string, stop: () => Promise<void> }>} the running Harness.
 */
export async function startHarness({ binPath, home, name, logPath }) {
  mkdirSync(dirname(logPath), { recursive: true });
  writeFileSync(logPath, '', 'utf8');
  let text = '';
  const append = (chunk) => {
    const piece = chunk.toString('utf8');
    appendFileSync(logPath, piece);
    text = `${text}${piece}`;
    if (text.length > LOG_MEMORY_LIMIT) text = text.slice(-LOG_MEMORY_LIMIT);
  };

  const child = spawn(process.execPath, [binPath, '--profile', name, '--no-open', '--port', '0'], {
    cwd: home,
    env: { ...process.env, DSH_HOME: home, NO_COLOR: '1', FORCE_COLOR: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', append);
  child.stderr.on('data', append);

  const whenExited = new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
    child.once('error', (error) => resolve({ code: null, signal: null, error }));
  });
  let stopping = false;
  child.once('exit', () => {
    if (!stopping) append('\n[e2e] the Harness exited on its own\n');
  });

  const log = () => text;

  /**
   * The serving URL the launcher printed, preferring the authenticated form.
   * @returns {string|undefined} the URL.
   */
  const printedUrl = () => {
    const candidates = [...text.matchAll(/https?:\/\/[\w.:[\]-]+(?::\d+)?\/[^\s"'<>]*/gu)].map((match) => match[0]);
    const local = candidates.filter((url) => /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\//u.test(url));
    return local.find((url) => url.includes('token=')) ?? local[0];
  };

  let url;
  try {
    await waitFor(
      () => {
        if (child.exitCode !== null || child.signalCode !== null) {
          throw new Error(`the Harness exited before printing its URL\n--- harness log ---\n${text}`);
        }
        const candidate = printedUrl();
        if (candidate === undefined) return false;
        url = candidate;
        return true;
      },
      { timeoutMs: URL_TIMEOUT_MS, intervalMs: 500, label: 'the Harness launch line' },
    );
  } catch (error) {
    await stopHarness();
    throw error;
  }

  /**
   * Exchange the launch token for the browser session cookie the GUI needs.
   * @returns {Promise<string>} the `Cookie` header value.
   */
  const mintCookie = async () => {
    const response = await fetch(url, { redirect: 'manual', headers: { accept: 'text/html' } });
    const raw = typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [response.headers.get('set-cookie')].filter((value) => typeof value === 'string' && value.length > 0);
    const pairs = raw.map((value) => value.split(';')[0]).filter((value) => value.includes('='));
    if (pairs.length === 0) {
      const body = await response.text().catch(() => '');
      throw new Error(
        `the launch URL did not mint a session cookie (HTTP ${response.status}); `
          + `a Harness with browser authentication answers 303 and Set-Cookie\n${body.slice(0, 400)}`,
      );
    }
    return pairs.join('; ');
  };

  const cookie = await mintCookie().catch(async (error) => {
    await stopHarness();
    throw error;
  });

  /** Stop the Harness, keeping its log. @returns {Promise<void>} resolves once gone. */
  async function stopHarness() {
    if (child.exitCode !== null || child.signalCode !== null) {
      await whenExited;
      return;
    }
    stopping = true;
    child.kill('SIGTERM');
    const timer = setTimeout(() => {
      append('\n[e2e] the Harness did not stop in time; killing it\n');
      child.kill('SIGKILL');
    }, STOP_TIMEOUT_MS);
    await whenExited;
    clearTimeout(timer);
  }

  return { url, cookie, log, stop: stopHarness, pid: child.pid };
}

/**
 * A JSON client for the plugin's management API, authenticated as the browser is.
 * @param {{ origin: string, cookie: string }} options - the Harness origin and its cookie.
 * @returns {{ get: Function, put: Function, post: Function, del: Function }} the client.
 */
export function apiClient({ origin, cookie }) {
  /**
   * One request against `/remote-cua/api`.
   * @param {string} method - HTTP method.
   * @param {string} path - route under the prefix.
   * @param {unknown} [body] - JSON body for a mutation.
   * @returns {Promise<any>} the parsed answer.
   */
  const request = async (method, path, body) => {
    const response = await fetch(`${origin}/remote-cua/api${path}`, {
      method,
      headers: {
        cookie,
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await response.text();
    let json;
    try {
      json = text.length > 0 ? JSON.parse(text) : undefined;
    } catch {
      throw new Error(`${method} ${path} answered HTTP ${response.status} with something that is not JSON: ${text.slice(0, 400)}`);
    }
    if (!response.ok || json?.ok === false) {
      throw new Error(`${method} ${path} was refused with HTTP ${response.status}: ${text.slice(0, 600)}`);
    }
    return json;
  };

  return {
    get: (path) => request('GET', path),
    put: (path, body) => request('PUT', path, body),
    post: (path) => request('POST', path),
    del: (path) => request('DELETE', path),
  };
}

/**
 * Fail with a message that carries the tail of the Harness log.
 * @param {Error} error - the original failure.
 * @param {() => string} log - log accessor.
 * @returns {Error} the annotated error.
 */
export function withHarnessLog(error, log) {
  const tail = log().split('\n').slice(-80).join('\n');
  return new Error(`${error instanceof Error ? error.message : String(error)}\n--- harness log (tail) ---\n${tail}`, {
    cause: error instanceof Error ? error : undefined,
  });
}

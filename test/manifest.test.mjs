/**
 * Manifest guards: the facts DSH reads at install and activation time.
 *
 * Nothing here imports the plugin. These tests read the files a person receives
 * in the tarball and check that they agree with each other — `package.json`
 * against its own `files` list, and `cordis.patch.yml` against the package name —
 * because a disagreement produces a profile that boots without this bundle and
 * a message that never explains why.
 *
 * Files owned by other authors (README, LICENSE, NOTICE) may not exist while the
 * bundle is still being assembled: their absence is reported as a diagnostic and
 * a skip rather than a failure, but a structural path (lib, locale, the patch,
 * the icon) missing is always a failure.
 *
 * Run: node --test test/manifest.test.mjs
 */

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

/** Package root, resolved from this file's own URL (no trailing separator). */
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

/** The manifest under test. */
const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

/** The Loader row id this bundle inserts. */
const ROW_ID = 'dsh-remote-cua';

/**
 * Paths the bundle must ship, but which other authors own and may not have
 * written yet. A missing one is reported, never failed: failing here would make
 * this suite the reason an unfinished file blocks everyone else.
 */
const PENDING_DOCS = new Set(['README.md', 'README.zh-CN.md', 'LICENSE', 'NOTICE']);

/**
 * Read one repository file.
 * @param {string} relative - path under the package root.
 * @returns {string} the file's text.
 */
function read(relative) {
  return readFileSync(join(ROOT, relative), 'utf8');
}

/**
 * Whether a `files` entry names something on disk.
 *
 * The list uses exactly two forms: a plain path, and one `docs/*.md` style glob
 * whose directory exists. Anything cleverer would be a packaging change this
 * test should notice rather than support.
 * @param {string} entry - one `files` value.
 * @returns {{ matched: number, glob: boolean }} how many paths it names.
 */
function matchesOf(entry) {
  if (!entry.includes('*')) return { matched: existsSync(join(ROOT, entry)) ? 1 : 0, glob: false };
  const star = entry.indexOf('*');
  const separator = entry.lastIndexOf('/', star);
  assert.notEqual(separator, -1, `unsupported glob in files: ${entry}`);
  const dir = join(ROOT, entry.slice(0, separator));
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return { matched: 0, glob: true };
  const pattern = entry.slice(separator + 1).replace(/[.]/gu, '\\.').replace(/\*/gu, '[^/]*');
  const expression = new RegExp(`^${pattern}$`, 'u');
  return { matched: readdirSync(dir).filter((name) => expression.test(name)).length, glob: true };
}

/**
 * The rows a Loader patch file inserts.
 *
 * Only the shape this repository uses is understood — a top-level `- insert:`
 * list of flat mappings — so a switched dialect fails here instead of silently
 * finding no rows. Comment lines are dropped before parsing.
 * @param {string} text - the YAML document.
 * @returns {{ id?: string, name?: string, fields: string[] }[]} the inserted rows.
 */
function insertedRows(text) {
  const rows = [];
  let inInsert = null;
  let current = null;
  for (const raw of text.split('\n')) {
    if (/^\s*#/u.test(raw)) continue;
    const line = raw.trimEnd();
    if (line.trim().length === 0) continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      inInsert = /^-\s*insert:\s*$/u.test(line) ? 0 : null;
      current = null;
      continue;
    }
    if (inInsert === null) continue;
    const rowStart = /^-\s*([A-Za-z0-9_-]+):\s*(.*)$/u.exec(line.trim());
    if (indent === 4 && rowStart !== null) {
      current = { [rowStart[1]]: unquote(rowStart[2]), fields: [rowStart[1]] };
      rows.push(current);
      continue;
    }
    const field = /^([A-Za-z0-9_-]+):\s*(.*)$/u.exec(line.trim());
    if (current !== null && field !== null) {
      current[field[1]] = unquote(field[2]);
      current.fields.push(field[1]);
    }
  }
  return rows;
}

/**
 * Strip the quoting a YAML scalar may carry.
 * @param {string} value - the raw scalar.
 * @returns {string} the value.
 */
function unquote(value) {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && (trimmed.startsWith("'") || trimmed.startsWith('"'))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

describe('dsh-remote-cua manifest', () => {
  it('is the package DSH must resolve and activate', () => {
    assert.equal(manifest.name, '@ds-hu/dsh-remote-cua');
    assert.match(manifest.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u);
    assert.equal(manifest.type, 'module');
    assert.equal(manifest.publishConfig?.access, 'public');
    assert.equal(manifest.main, 'lib/index.js');
    assert.equal(manifest.license, 'MIT');
  });

  it('declares the DSH release lines it was verified against', () => {
    const range = manifest.engines?.dsh;
    assert.equal(typeof range, 'string', 'engines.dsh must be a string');
    // DSH matches `engines.dsh` with prereleases participating, so an alternative
    // that drops its prerelease tag rejects the very runtime it declares.
    const alternatives = range.split('||').map((part) => part.trim());
    assert.ok(alternatives.length > 0);
    for (const alternative of alternatives) {
      assert.match(alternative, /^\^\d+\.\d+\.\d+-[0-9A-Za-z.-]+$/u, `${alternative} must be one caret range that keeps its prerelease tag`);
    }
    assert.ok(range.includes('^0.4.'), 'the bundle must declare the 0.4 line it is developed against');
    assert.equal(typeof manifest.engines?.node, 'string');
  });

  it('exports both halves and the files DSH serves beside them', () => {
    const exported = manifest.exports ?? {};
    assert.equal(exported['.'], './lib/index.js');
    assert.equal(exported['./client'], './lib/client.js');
    assert.equal(exported['./locale/*.json'], './locale/*.json');
    assert.equal(exported['./icon'], './icon.svg');
    assert.equal(exported['./package.json'], './package.json');
  });

  it('declares one bundle patch and a web client half', () => {
    assert.deepEqual(manifest.dsh?.bundle?.patch, ['./cordis.patch.yml']);
    assert.equal(manifest.dsh?.client?.platform, 'web');
    assert.ok(
      (manifest.dsh?.client?.inject ?? []).includes('@deepseek-ai/dsh-client-locale'),
      'the browser half registers dictionaries, so it must inject the locale service',
    );
  });

  it('runs the suites the check workflow runs', () => {
    assert.equal(manifest.scripts?.test, 'node --test test/*.test.mjs');
    assert.equal(typeof manifest.scripts?.check, 'string');
    assert.match(manifest.scripts.check, /npm test/u);
    // The gateway library is imported in-process, so its range must be a real one.
    assert.match(manifest.dependencies?.supergateway ?? '', /^\^4\.5\./u);
  });

  it('ships every path it lists, or reports the ones still being written', (t) => {
    const entries = manifest.files ?? [];
    assert.ok(entries.length > 0, 'the package must list the files it ships');
    const missing = [];
    const pending = [];
    for (const entry of entries) {
      const { matched, glob } = matchesOf(entry);
      if (matched > 0) continue;
      if (!glob && PENDING_DOCS.has(entry)) pending.push(entry);
      else missing.push(entry);
    }
    assert.deepEqual(missing, [], `these files entries name nothing on disk: ${missing.join(', ')}`);
    for (const entry of pending) {
      t.diagnostic(`${entry} is listed in files but not written yet; it is owned by another author`);
    }
    // The structural half of the tarball can never be pending.
    for (const required of ['lib', 'locale', 'cordis.patch.yml', 'icon.svg']) {
      assert.ok(entries.includes(required), `files must ship ${required}`);
      assert.ok(existsSync(join(ROOT, required)), `${required} must exist`);
    }
  });

  it('ships the modules the contract maps', () => {
    for (const module of ['index.js', 'settings.js', 'gateway.js', 'service.js', 'api.js', 'http.js', 'tool.js', 'client.js']) {
      assert.ok(existsSync(join(ROOT, 'lib', module)), `lib/${module} must exist`);
    }
  });

  it('inserts exactly one Loader row named after this package', () => {
    const rows = insertedRows(read('cordis.patch.yml'));
    assert.equal(rows.length, 1, `the patch must insert one row, found ${rows.length}`);
    const [row] = rows;
    assert.equal(row.id, ROW_ID);
    assert.equal(row.name, manifest.name, 'the row name must be the package name the profile installed');
    assert.deepEqual(row.fields.sort(), ['id', 'name'], 'the row carries no config: settings live in the plugin data directory');
  });

  it('agrees with package.json about the bundle patch path', () => {
    const patch = join(ROOT, manifest.dsh.bundle.patch[0]);
    assert.ok(existsSync(patch), 'the declared bundle patch must exist');
    assert.equal(dirname(patch), ROOT, 'the patch must sit at the package root, where DSH reads it');
  });

  it('registers its browser module under the package name', (t) => {
    const clientPath = join(ROOT, 'lib', 'client.js');
    if (!existsSync(clientPath)) {
      t.skip('lib/client.js is not written yet; the module id cannot be checked');
      return;
    }
    const client = read('lib/client.js');
    const loaded = /__ModuleLoader__\s*\.\s*load\s*\(\s*\{[\s\S]{0,200}?id:\s*["']([^"']+)["']/u.exec(client);
    assert.notEqual(loaded, null, 'lib/client.js must call window.__ModuleLoader__.load with an id');
    assert.equal(loaded[1], manifest.name, 'the client module id must equal the package name');
    // The row the slot key is built from, so a rename of either half fails here.
    assert.ok(client.includes(`"${ROW_ID}"`), `lib/client.js must name the Loader row id ${ROW_ID}`);
  });

  it('ships the locale files its client dictionaries live beside', (t) => {
    const localeDir = join(ROOT, 'locale');
    if (!existsSync(localeDir)) {
      t.skip('locale/ is not written yet');
      return;
    }
    const files = readdirSync(localeDir).filter((name) => name.endsWith('.json'));
    assert.ok(files.length > 0, 'locale/ must hold at least one dictionary');
    for (const file of files) {
      const document = JSON.parse(readFileSync(join(localeDir, file), 'utf8'));
      assert.equal(typeof document, 'object', `${file} must hold a JSON object`);
      assert.equal(typeof document.meta?.title, 'string', `${file} must describe the bundle`);
    }
  });
});

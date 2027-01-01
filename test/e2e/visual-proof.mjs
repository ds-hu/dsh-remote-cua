/**
 * The browser proof: a person opens the Plugins page, finds this bundle's row,
 * opens its configuration control, presses Start, and sees a running endpoint.
 *
 * The selectors are the ones the two halves actually publish — this plugin's own
 * `data-testid` hooks, and the plugin manager's `data-plugin-*` attributes, which
 * that package uses itself for scrolling and highlighting — plus the localized
 * labels those packages give their controls, because the browser context forces
 * the `en` dictionary.
 *
 * Reaching the page is written as a ladder of real user actions rather than one
 * fixed path: the sidebar's panel list, the installed-plugin entry, the row's
 * "Configure" button and the detail's Settings tab are all clicked in turn until
 * this plugin's root is on screen. The plugin manager is another package's UI,
 * so a step that can be reordered must not break the proof; the ladder logs
 * which action worked and dumps the page when none does.
 *
 * Every step is defensive in the same way: a failure writes a screenshot and the
 * page's HTML/visible text into the artifact directory before it throws, because
 * a CI-only UI failure is otherwise a guessing game.
 *
 * @module test/e2e/visual-proof
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The bundle whose row is under test. */
const BUNDLE = '@ds-hu/dsh-remote-cua';

/** Loader row id inside the bundle. */
const ROW = 'dsh-remote-cua';

/** This plugin's management page root; the target of every navigation step. */
const PAGE_ROOT = '[data-testid="rc-page"]';

/** How long a UI target may take to appear. */
const STEP_TIMEOUT_MS = 30_000;

/** Pressing Start can take a moment: the page polls every 4 s. */
const RUNNING_TIMEOUT_MS = 90_000;

/** How long the shell must stay free of modals before the proof moves on. */
const SETTLE_MS = 1_500;

/**
 * @param {string} value - raw text.
 * @returns {string} a filename-safe fragment.
 */
function slug(value) {
  return value.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-|-$/gu, '').slice(0, 60);
}

/**
 * Return the first of several locator candidates that is visible.
 *
 * DSH's plugin manager is another package's UI: its structural hooks are real but
 * may be renamed, so each target has a labelled fallback and a failure message
 * that says which candidates were tried.
 * @param {any} page - the Playwright page.
 * @param {any[]} locators - candidate locators, most precise first.
 * @param {{ label: string, timeoutMs?: number }} options - description and bound.
 * @returns {Promise<any>} the visible locator.
 */
async function awaitVisible(page, locators, { label, timeoutMs = STEP_TIMEOUT_MS }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    for (const locator of locators) {
      const first = locator.first();
      if ((await first.count()) > 0 && (await first.isVisible().catch(() => false))) return first;
    }
    if (Date.now() > deadline) throw new Error(`no visible candidate for ${label} (tried ${locators.length})`);
    await page.waitForTimeout(250);
  }
}

/**
 * Acknowledge the first-run notices that cover the shell.
 *
 * A `DSH_HOME` that has never been opened has not acknowledged the preview
 * notice yet, so the shell seats a modal above everything else and its mask
 * swallows every pointer event: a later step then times out on a page that is
 * fully rendered but unreachable. Acknowledging it in the browser is what a
 * person arriving at a new installation does, and it keeps this suite out of
 * another package's private storage, which is where the acknowledgement lives.
 *
 * The loop is deliberately generous on both ends: the welcome state arrives over
 * HTTP after the first paint, so a dialog can appear late, and more than one
 * notice may queue up. It stops once no dialog has been seen for `SETTLE_MS`.
 *
 * @param {any} page - the Playwright page.
 * @param {{ log?: (line: string) => void, timeoutMs?: number }} [options] - reporting and bound.
 * @returns {Promise<string[]>} the accessible names of the dialogs dismissed, in order.
 */
async function dismissFirstRunDialogs(page, { log = () => {}, timeoutMs = STEP_TIMEOUT_MS } = {}) {
  const dismissed = [];
  const deadline = Date.now() + timeoutMs;
  // The acknowledgement word of each supported dictionary; matching it picks the
  // primary action when a modal also offers a secondary one.
  const acknowledge = /^(continue|got it|ok|i understand|继续|知道了|我明白)$/iu;
  let clearSince = null;
  while (Date.now() < deadline) {
    const dialog = page.locator('[role="dialog"]:visible').first();
    if ((await dialog.count()) === 0) {
      clearSince ??= Date.now();
      if (Date.now() - clearSince >= SETTLE_MS) return dismissed;
      await page.waitForTimeout(200);
      continue;
    }
    clearSince = null;
    const name = (await dialog.getAttribute('aria-label')) ?? 'dialog';
    const buttons = dialog.locator('button:visible');
    const count = await buttons.count();
    if (count === 0) {
      // The body of a notice can paint before its action row; give it a turn.
      await page.waitForTimeout(250);
      continue;
    }
    let chosen = count - 1;
    for (let index = 0; index < count; index += 1) {
      const text = (await buttons.nth(index).innerText().catch(() => '')).trim();
      if (acknowledge.test(text)) {
        chosen = index;
        break;
      }
    }
    await buttons.nth(chosen).click({ timeout: 10_000 });
    await page
      .locator('[role="dialog"]')
      .first()
      .waitFor({ state: 'hidden', timeout: 15_000 })
      .catch(() => {});
    dismissed.push(name);
    log(`dismissed the "${name}" dialog`);
  }
  return dismissed;
}

/**
 * Run the browser proof.
 * @param {{ authUrl: string, artifactsDir: string, log?: (line: string) => void }} options - the authenticated GUI URL and where to write evidence.
 * @returns {Promise<{ endpointUrl: string, screenshots: string[], consoleErrors: string[] }>} what the UI showed.
 */
export async function visualProof({ authUrl, artifactsDir, log = () => {} }) {
  let playwright;
  try {
    playwright = await import('playwright');
  } catch (error) {
    throw new Error(`playwright is not installed, so the visual proof cannot run: ${error instanceof Error ? error.message : String(error)}`);
  }
  const { chromium } = playwright;

  const screenshotsDir = join(artifactsDir, 'screenshots');
  mkdirSync(screenshotsDir, { recursive: true });

  // The runner's Chromium runs as an unprivileged user in a container; the
  // sandbox needs features GitHub-hosted runners do not always provide.
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  // `locale` pins the `en` dictionary, so the labels below are the ones in
  // locale/en.json rather than whatever the runner's LANG would select.
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'en-US', colorScheme: 'light' });
  const page = await context.newPage();

  const consoleErrors = [];
  const pageErrors = [];
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => pageErrors.push(error instanceof Error ? error.stack ?? error.message : String(error)));

  /**
   * Save everything needed to diagnose a UI failure.
   * @param {string} label - what was happening.
   * @returns {Promise<void>} resolves once written.
   */
  const dump = async (label) => {
    const name = slug(label);
    const written = [];
    try {
      const file = join(screenshotsDir, `failure-${name}.png`);
      await page.screenshot({ path: file, fullPage: true });
      written.push(file);
    } catch {
      /* a broken page may not be screenshot-able; the HTML dump still helps */
    }
    try {
      writeFileSync(join(artifactsDir, `failure-${name}.html`), await page.content(), 'utf8');
      writeFileSync(join(artifactsDir, `failure-${name}.txt`), await page.evaluate(() => document.body.innerText), 'utf8');
    } catch {
      /* nothing more to say */
    }
    log(`  wrote diagnostics: ${written.join(', ') || '(screenshot unavailable)'}, failure-${name}.html, failure-${name}.txt`);
  };

  /**
   * Run one step, dumping evidence when it fails.
   * @param {string} label - what the step does.
   * @param {() => Promise<any>} body - the step.
   * @returns {Promise<any>} its result.
   */
  const step = async (label, body) => {
    log(`• ${label}`);
    try {
      return await body();
    } catch (error) {
      await dump(label);
      throw new Error(`visual step "${label}" failed: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error instanceof Error ? error : undefined,
      });
    }
  };

  try {
    await step('open the authenticated GUI', async () => {
      await page.goto(authUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
      const booted = Date.now() + STEP_TIMEOUT_MS;
      for (;;) {
        const ready = await page.evaluate(() => document.querySelectorAll('nav button[aria-label]').length > 0);
        if (ready) return;
        if (Date.now() > booted) throw new Error('the Web shell never rendered its sidebar');
        await page.waitForTimeout(250);
      }
    });

    await step('dismiss the first-run notice', async () => {
      const dismissed = await dismissFirstRunDialogs(page, { log });
      if (dismissed.length === 0) log('no first-run dialog was shown');
      // A modal left open is the one failure worth naming here: every later step
      // would report a timeout on a control whose click the mask intercepted.
      const blocking = await page.locator('[role="dialog"]:visible').count();
      if (blocking > 0) throw new Error('a modal is still open, so its mask would intercept every click');
    });

    await step('open the Plugins panel', async () => {
      // `sidebar.panellist` renders a <nav> of panel buttons whose accessible
      // name is the panel's localized label. The plugin panel can never be
      // unpinned, so it is always one of them — collapsed or wide.
      const plugins = await awaitVisible(
        page,
        [
          page.locator('nav button[aria-label="Plugins"]'),
          page.locator('button[aria-label="Plugins"]'),
          page.locator('nav button[aria-label*="plugin" i]'),
          page.locator('nav button[aria-label*="插件"]'),
        ],
        { label: 'the Plugins panel button' },
      );
      await plugins.click();
      await page.locator('section[data-plugin-panel]').first().waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    });

    await step("reach this bundle's management page", async () => {
      const reached = () =>
        page
          .locator(PAGE_ROOT)
          .first()
          .isVisible()
          .catch(() => false);

      /**
       * Click the first visible candidate, if any.
       * @param {any[]} locators - candidates, most precise first.
       * @param {string} label - what is being opened.
       * @param {number} timeoutMs - how long the candidate may take to appear.
       * @returns {Promise<boolean>} whether a click happened.
       */
      const click = async (locators, label, timeoutMs) => {
        try {
          const target = await awaitVisible(page, locators, { label, timeoutMs });
          await target.click();
          // The page mounts and then fetches `/state`, so one click may need a
          // few seconds before the root exists; waiting here keeps the next rung
          // from clicking a control the finished render has replaced.
          await page.locator(PAGE_ROOT).first().waitFor({ state: 'visible', timeout: 5_000 }).catch(() => {});
          return true;
        } catch {
          return false;
        }
      };

      // Each rung is one action a person would take. The installed list may hide
      // this bundle behind "Show N more", the detail may open on another tab,
      // and the row's button may be reached before or after that tab switch, so
      // the order tolerates both.
      const rungs = [
        {
          label: 'the "show more" control of the installed list',
          locators: () => [page.getByRole('button', { name: /^show \d+ more$/i })],
          timeoutMs: 1_500,
        },
        {
          label: 'the installed plugin entry',
          locators: () => [
            page.locator(`[data-plugin-package="${BUNDLE}"] button`),
            page.locator('[data-plugin-package*="remote-cua"] button'),
            page.getByRole('button', { name: /Remote Computer Use/ }),
          ],
          timeoutMs: 20_000,
        },
        {
          label: "the row's Configure button",
          locators: () => [
            // `configureRow` is the plugin manager's own label: "Configure <row>".
            page.locator(`[data-plugin-row*="${ROW}"] button[aria-label^="Configure"]`),
            page.locator(`[data-plugin-row*="${ROW}"] button`),
          ],
          timeoutMs: 10_000,
        },
        {
          label: "the detail's Settings tab",
          locators: () => [
            // Scoped to the panel on purpose: the sidebar has a Settings panel
            // button of its own, and clicking that would leave the Plugins page.
            page.locator('section[data-plugin-panel]').getByRole('tab', { name: 'Settings', exact: true }),
          ],
          timeoutMs: 3_000,
        },
        {
          label: "the row's Configure button after opening the Settings tab",
          locators: () => [
            page.locator(`[data-plugin-row*="${ROW}"] button[aria-label^="Configure"]`),
            page.locator(`[data-plugin-row*="${ROW}"] button`),
            page.locator('section[data-plugin-panel] [data-plugin-row] button[aria-label^="Configure"]'),
          ],
          timeoutMs: 10_000,
        },
      ];

      for (const rung of rungs) {
        if (await reached()) {
          log('  the management page is already on screen');
          return;
        }
        if (await click(rung.locators(), rung.label, rung.timeoutMs)) log(`  opened ${rung.label}`);
      }
      if (!(await reached())) {
        const rows = await page.locator('[data-plugin-row]').allInnerTexts().catch(() => []);
        const headings = await page.locator('h1, h2, h3').allInnerTexts().catch(() => []);
        throw new Error(
          'no [data-testid="rc-page"] after trying every control; '
            + `headings on screen: ${JSON.stringify(headings.slice(0, 8))}; `
            + `plugin rows on screen: ${JSON.stringify(rows.slice(0, 8))}`,
        );
      }
    });

      await step('assert the management page rendered', async () => {
      await page.locator('[data-testid="rc-status"]').first().waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
      const loadError = page.locator('[data-testid="rc-load-error"]');
      if ((await loadError.count()) > 0 && (await loadError.first().isVisible())) {
        throw new Error(`the page reported a load error: ${(await loadError.first().innerText()).slice(0, 400)}`);
      }
      // The page takes its first state from the polling request, so wait for the
      // loading placeholder rather than reading a half-rendered card.
      await page.locator('[data-testid="rc-loading"]').first().waitFor({ state: 'detached', timeout: STEP_TIMEOUT_MS }).catch(() => {});
      // The gateway was stopped before this step, so the page must say so.
      await page.locator('[data-testid="rc-state-word"][data-state="stopped"]').first().waitFor({ timeout: STEP_TIMEOUT_MS });
    });

    const endpointUrl = await step('press Start and wait for a running endpoint', async () => {
      const start = await awaitVisible(page, [page.locator('[data-testid="rc-action-start"]')], { label: 'the Start button' });
      if (await start.isDisabled()) throw new Error('the Start button is disabled although the gateway reports stopped');
      await start.click();
      await page.locator('[data-testid="rc-action-start"][aria-busy="true"]').first().waitFor({ timeout: 15_000 }).catch(() => {});
      await page
        .locator('[data-testid="rc-state-word"][data-state="running"]')
        .first()
        .waitFor({ timeout: RUNNING_TIMEOUT_MS });
      // The URL is a status row's value with a copy button beside it; read the
      // row, and fall back to the whole status card if the button is renamed.
      const copy = page.locator('[data-testid="rc-copy-url"]');
      const rowText = (await copy.count()) > 0
        ? await copy.first().evaluate((element) => element.parentElement?.textContent ?? '')
        : await page.locator('[data-testid="rc-status"]').first().innerText();
      const match = /https?:\/\/\S*\/mcp/u.exec(rowText);
      if (match === null) throw new Error(`the status card shows no endpoint URL: ${rowText.slice(0, 300)}`);
      return match[0];
    });
    log(`  the page shows ${endpointUrl}`);

    const screenshots = [];
    /**
     * Capture one screenshot.
     * @param {string} name - the file stem.
     * @returns {Promise<void>} resolves once written.
     */
    const capture = async (name) => {
      const file = join(screenshotsDir, `${name}.png`);
      await page.screenshot({ path: file, fullPage: true });
      screenshots.push(file);
      log(`  captured ${file}`);
    };

    await step('capture the light theme', () => capture('remote-cua-light'));

    await step('capture the dark theme', async () => {
      // The theme service follows `prefers-color-scheme` while its preference is
      // "system", which is what a fresh browser context has, and paints the dark
      // attribute on <body>. A deployment whose preference was already set to
      // "light" ignores the emulation: that is a fact about the Harness, not a
      // failure of this plugin, so it is reported and the proof continues.
      await page.emulateMedia({ colorScheme: 'dark' });
      const dark = page.locator('body[data-ds-dark-theme]').first();
      try {
        await dark.waitFor({ timeout: 15_000 });
      } catch {
        log('  note: the page did not switch to the dark theme, so no dark screenshot was taken');
        await page.emulateMedia({ colorScheme: 'light' });
        return;
      }
      await page.waitForTimeout(300);
      await capture('remote-cua-dark');
      await page.emulateMedia({ colorScheme: 'light' });
      await dark.waitFor({ state: 'detached', timeout: 15_000 }).catch(() => {});
    });

    await step('capture the narrow layout', async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(800);
      // A phone-width shell may replace the docked panel with its own compact
      // layout; that is the Harness's business, not this plugin's, so a layout
      // that drops the page is reported instead of failing the proof.
      const visible = await page
        .locator(PAGE_ROOT)
        .first()
        .isVisible()
        .catch(() => false);
      if (!visible) {
        log('  note: the page is not visible at 390px, so no narrow screenshot was taken');
        return;
      }
      await capture('remote-cua-narrow-390');
    });

    if (pageErrors.length > 0) {
      await dump('uncaught page error');
      throw new Error(`the page threw ${pageErrors.length} uncaught error(s); first: ${pageErrors[0].slice(0, 500)}`);
    }
    if (consoleErrors.length > 0) {
      // Console errors are reported, not fatal: a missing favicon must not fail a
      // proof about the plugin. Uncaught exceptions above are the hard failure.
      log(`  note: ${consoleErrors.length} console error(s); first: ${consoleErrors[0].slice(0, 300)}`);
    }
    return { endpointUrl, screenshots, consoleErrors };
  } finally {
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }
}

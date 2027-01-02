import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { Browser, Page } from 'playwright-core';
import { INTERRUPTED } from '../../src/shared/failed-update.js';
import type { ContainerRecord, PendingUpdate, StackRecord } from '../../src/shared/types.js';
import {
  ADMIN,
  launch,
  openPage,
  a11yKey,
  seriousA11y,
  type Seeded,
  LONG_IMAGE,
  shot,
  sidewaysOverflow,
  SMALL_WIDTHS,
  startServer,
  WIDTHS,
} from './harness.js';
import './machines.js';

// T08: the screens, in a real Chromium, against a real built client and a seeded server. Each test runs at 1440 and 390.
// Critical and serious axe findings that exist today, as `where: rule impact ×elements`. The test fails on any other, on
// more elements, on a higher severity, and on one that is gone (edit its line then), so this list only ever shrinks.
// Each is a real gap in the screens, not a test quirk.
// X06/X07/X09 emptied these lists: zero critical or serious axe findings on the six views, one stack detail and every dialog.
const KNOWN_A11Y: string[] = [];
const KNOWN_A11Y_PHONE: string[] = [];
const KNOWN_A11Y_DIALOGS: Record<number, string[]> = { 1440: [], 390: [] };

const RESTART_ERROR = 'restart refused by the test';
let browser: Browser;
before(async () => {
  browser = await launch();
});
after(async () => {
  await browser?.close();
});

/** On a phone the Stacks tools and filters are folded; wider screens have no fold. */
async function openTools(page: Page): Promise<void> {
  const fold = page.getByRole('button', { name: /^Tools & filters/ });
  if ((await fold.isVisible()) && (await fold.getAttribute('aria-expanded')) === 'false') await fold.click();
}

async function openStack(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name: 'Stacks', exact: true }).click();
  await page.getByPlaceholder('Filter stacks by name...').fill(name);
  await page.getByTitle(name, { exact: true }).first().click();
  await openActions(page);
}

/** The stack page shows one main button; the others are in a folded list. */
async function openActions(page: Page, timeout?: number): Promise<void> {
  const more = page.getByTestId('more-actions');
  await more.waitFor(timeout ? { timeout } : {});
  if (!(await more.evaluate((el) => (el as HTMLDetailsElement).open))) await more.getByText('More actions', { exact: true }).click();
  for (const o of await page.getByTestId('update-options').all()) if (!(await o.evaluate((el) => (el as HTMLDetailsElement).open))) await o.locator('summary').click();
}

/** One choice on the stack page (an update level, a rule, what an agent may do), by its raw word. */
const choice = (page: Page, raw: string) => page.locator(`[data-choice="${raw}"]`);

for (const w of WIDTHS) {
  describe(`browser at ${w.width}px`, () => {
    let s: Seeded;
    before(async () => {
      s = await startServer({
        docker: {
          composeRestart: async () => {
            throw new Error(RESTART_ERROR);
          },
        },
      });
    });
    after(async () => {
      await s?.close();
    });

    it('first run: the setup form creates the operator and lands on the app', async () => {
      const fresh = await startServer({ firstRun: true });
      const { page, context, errors } = await openPage(browser, fresh, w, true);
      try {
        await page.goto(fresh.url);
        await page.getByRole('button', { name: 'Initialize Quietus' }).waitFor();
        await shot(page, 'first-run-setup', w);
        await page.getByLabel('Username').fill('operator');
        await page.getByLabel('Password', { exact: true }).fill('a-long-passphrase');
        await page.getByLabel('Confirm Password').fill('a-long-passphrase');
        await page.getByRole('button', { name: 'Initialize Quietus' }).click();
        await page.getByRole('button', { name: 'Stacks', exact: true }).waitFor();
        assert.equal(fresh.db.hasAdminUser(), true);
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
        await fresh.close();
      }
    });

    it('a wrong password shows an error and stays on the form', async () => {
      const { page, context } = await openPage(browser, s, w, true);
      try {
        await page.goto(s.url);
        await page.getByLabel('Username').fill(ADMIN.username);
        await page.getByLabel('Password', { exact: true }).fill('not-the-password');
        await page.getByRole('button', { name: 'Sign In' }).click();
        await page.locator('p.text-danger').waitFor();
        await shot(page, 'login-error', w);
        assert.equal(await page.getByRole('button', { name: 'Sign In' }).isVisible(), true);
      } finally {
        await context.close();
      }
    });

    it('after login each data endpoint is fetched once (X15)', async () => {
      const { page, context, errors } = await openPage(browser, s, w, true);
      try {
        await page.goto(s.url);
        s.requests.length = 0;
        await page.getByLabel('Username').fill(ADMIN.username);
        await page.getByLabel('Password', { exact: true }).fill(ADMIN.password);
        await page.getByRole('button', { name: 'Sign In' }).click();
        await page.getByRole('button', { name: 'Stacks', exact: true }).waitFor();
        await page.waitForTimeout(1000);
        for (const endpoint of ['/api/auth/login', '/api/overview', '/api/stacks', '/api/queue', '/api/settings']) {
          assert.equal(s.requests.filter((p) => p === endpoint).length, 1, `${endpoint} requests: ${s.requests.join(' ')}`);
        }
        await shot(page, 'overview', w);
        // the header logo is the bundled PNG and it loaded
        assert.ok(await page.locator('aside img').first().evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth >= 128), 'header logo loaded');
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    });

    it('the code editor is fetched only when a file is opened, and scripts arrive compressed and cached (X15)', async () => {
      const { page, context } = await openPage(browser, s, w);
      const scripts = new Map<string, { encoding: string | undefined; cache: string | undefined }>();
      page.on('response', (r) => {
        const p = new URL(r.url()).pathname;
        if (p.startsWith('/assets/') && p.endsWith('.js')) scripts.set(p, { encoding: r.headers()['content-encoding'], cache: r.headers()['cache-control'] });
      });
      try {
        await page.goto(s.url);
        await page.getByRole('button', { name: 'Stacks', exact: true }).waitFor();
        await page.waitForTimeout(800);
        const before = [...scripts.keys()];
        assert.ok(before.length >= 1, 'the first load fetched its scripts');
        await openStack(page, 'stack-18');
        await page.getByRole('button', { name: /^Settings files \(\d+\)/ }).click();
        await page.locator('.cm-content').waitFor();
        const added = [...scripts.keys()].filter((p) => !before.includes(p));
        assert.ok(added.length >= 1, `opening a file fetched the editor: before ${before.join(' ')}`);
        for (const [p, h] of scripts) {
          assert.equal(h.encoding, 'gzip', `${p} content-encoding`);
          assert.match(h.cache ?? '', /immutable/, `${p} cache-control`);
        }
      } finally {
        await context.close();
      }
    });

    it('classify a stack: the tier button saves it', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await openStack(page, 'stack-10');
        assert.equal(s.db.getStack('stack-10')?.tier, 'unassigned');
        await choice(page, 'auto-minor').click();
        await page.waitForFunction(() => document.body.innerText.includes('Saved as auto-minor'));
        assert.equal(s.db.getStack('stack-10')?.tier, 'auto-minor');
        await shot(page, 'stack-detail-policy', w);
      } finally {
        await context.close();
      }
    });

    it('open a stack detail: tabs, logs, and the self stack is marked', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await openStack(page, 'quietus');
        await page.getByText('Self (protected)').waitFor();
        await page.getByRole('button', { name: /^Images \(\d+\) & Logs/ }).click();
        await page.getByText('quietus | listening on :80').first().waitFor();
        await shot(page, 'stack-detail-logs', w);
      } finally {
        await context.close();
      }
    });

    it('edit and save a file: the content reaches the disk', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await openStack(page, 'stack-12');
        await page.getByRole('button', { name: /^Settings files \(\d+\)/ }).click();
        await page.getByRole('button', { name: 'docker-compose.yml', exact: true }).click();
        const editor = page.locator('.cm-content');
        await editor.waitFor();
        await editor.click();
        await page.keyboard.press('Control+End');
        await page.keyboard.type('\n# edited by the browser test');
        await shot(page, 'stack-detail-files', w);
        await page.getByRole('button', { name: 'Save File (no restart)' }).click();
        await page.getByText('Saved docker-compose.yml').waitFor();
        const onDisk = fs.readFileSync(path.join(s.dir, 'stacks', 'stack-12', 'docker-compose.yml'), 'utf8');
        assert.match(onDisk, /# edited by the browser test/);
      } finally {
        await context.close();
      }
    });

    it('a failed action shows its error', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await openStack(page, 'stack-14');
        await page.getByRole('button', { name: 'Restart', exact: true }).first().click();
        await page.getByText(RESTART_ERROR).first().waitFor();
        await shot(page, 'stack-action-error', w);
      } finally {
        await context.close();
      }
    });

    it('X11: the Stacks list is one table that scrolls with the page; all 36 stacks are reachable, none behind an inner scroller', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await page.getByRole('button', { name: 'Stacks', exact: true }).click();
        const rows = page.locator('table tbody tr');
        await rows.first().waitFor();
        assert.equal(await rows.count(), 36);
        await shot(page, 'x11-stacks-list', w);
        const scrollers = await page.evaluate(() => {
          const out: string[] = [];
          for (let el = document.querySelector('table')?.parentElement ?? null; el && el !== document.documentElement; el = el.parentElement) {
            const oy = getComputedStyle(el).overflowY;
            if ((oy === 'auto' || oy === 'scroll') && el.scrollHeight > el.clientHeight + 1) out.push(`${el.tagName}.${el.className}`);
          }
          return out;
        });
        assert.deepEqual(scrollers, [], 'no element around the list scrolls by itself');
        const last = rows.last();
        await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
        const where = await last.evaluate((el) => ({ bottom: el.getBoundingClientRect().bottom, inner: window.innerHeight, y: window.scrollY }));
        assert.ok(where.y > 0, 'the page itself scrolled');
        assert.ok(where.bottom <= where.inner + 1, `the last stack is on screen after a page scroll: ${JSON.stringify(where)}`);
        assert.equal(await sidewaysOverflow(page), 0);
      } finally {
        await context.close();
      }
    });

    it('X11: a filter that matches nothing says so, and no stack action button is left in the page', async () => {
      const { page, context } = await openPage(browser, s, w);
      const actions = page.getByRole('button', { name: /^(Start|Restart|Rebuild|Download only|Remove leftovers|Stop|Remove, keep data|Delete app\.\.\.|Back up now|Ask the agent)$/ });
      try {
        await page.goto(s.url);
        await openStack(page, 'stack-16');
        assert.ok((await actions.count()) > 0, 'the open stack shows its action buttons');
        await page.keyboard.press('Escape');
        await page.getByRole('dialog').waitFor({ state: 'detached' });
        await page.getByPlaceholder('Filter stacks by name...').fill('no-such-stack-anywhere');
        await page.getByText('No stacks match').waitFor();
        assert.equal(await page.locator('table tbody tr').count(), 0);
        assert.equal(await actions.count(), 0, 'no action button of a stack that is not shown');
        assert.equal(await page.getByRole('dialog').count(), 0, 'no detail sheet');
        await shot(page, 'x11-stacks-empty', w);
      } finally {
        await context.close();
      }
    });

    it('X11: the sheet stays open when the stack\'s own change takes it out of the active filter', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await page.getByRole('button', { name: 'Stacks', exact: true }).click();
        await openTools(page);
        await page.getByRole('button', { name: 'unassigned', exact: true }).first().click();
        await openStack(page, 'stack-17');
        assert.equal(s.db.getStack('stack-17')?.tier, 'unassigned');
        await choice(page, 'auto-minor').click();
        await page.waitForFunction(() => document.body.innerText.includes('Saved as auto-minor'));
        assert.equal(s.db.getStack('stack-17')?.tier, 'auto-minor');
        const sheet = page.getByRole('dialog', { name: 'stack-17', exact: true });
        await page.waitForTimeout(500);
        assert.equal(await sheet.count(), 1, 'the sheet is still open');
        assert.ok(await page.getByTestId('more-actions').isVisible());
        await page.keyboard.press('Escape');
        await sheet.waitFor({ state: 'detached' });
        assert.equal(await page.locator('table tbody tr').count(), 0, 'the filter still applies once the sheet is closed');
      } finally {
        await context.close();
      }
    });

    it('X11: the stack opens in a side sheet (full width on a phone); advanced settings start collapsed; dangerous actions sit in their own group', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await openStack(page, 'stack-16');
        const sheet = page.getByRole('dialog', { name: 'stack-16', exact: true });
        const box = await sheet.boundingBox();
        assert.ok(box, 'the sheet is on screen');
        if (w.width === 390) assert.ok(box.width >= w.width - 1, `the sheet takes the full phone width: ${box.width}`);
        else assert.ok(box.width < w.width * 0.7 && box.x + box.width >= w.width - 1, `a sheet on the right, not the whole page: ${JSON.stringify(box)}`);
        await shot(page, 'x11-stack-sheet', w);

        const advanced = page.getByTestId('advanced-settings');
        assert.equal(await advanced.evaluate((el) => (el as HTMLDetailsElement).open), false, 'advanced settings start collapsed');
        const probe = page.getByPlaceholder('FATAL|disk image malformed');
        assert.equal(await probe.isVisible(), false);
        await advanced.getByText(/^Advanced settings/).click();
        await probe.waitFor();
        assert.equal(await advanced.evaluate((el) => (el as HTMLDetailsElement).open), true);
        assert.ok(await advanced.getByText('HTTP Health Probe URL').isVisible());
        assert.ok(await advanced.getByText('Operator Runbook').isVisible());
        assert.ok(await advanced.getByText('Schedule:').isVisible());
        await shot(page, 'x11-stack-advanced', w);

        const danger = sheet.getByRole('group', { name: 'Dangerous actions' });
        const routine = sheet.getByRole('group', { name: 'Routine actions' });
        const names = async (g: typeof danger) => (await g.getByRole('button').allInnerTexts()).map((t) => t.trim());
        assert.deepEqual(await names(danger), ['Stop', 'Remove, keep data', 'Delete app...']);
        assert.deepEqual(await names(routine), ['Start', 'Restart', 'Back up now', 'Ask the agent', 'Rebuild', 'Download only', 'Remove leftovers']);
        assert.equal(await sidewaysOverflow(page), 0);
      } finally {
        await context.close();
      }
    });

    it('0.2.1: the owner repairs a stack from its page: networks and ports, a command, a forced recreate; a protected stack takes no command', async () => {
      const ran: string[][] = [];
      const ups: unknown[] = [];
      const own = await startServer({
        docker: {
          inspectContainer: (async () => ({
            HostConfig: { NetworkMode: 'media_default', PortBindings: { '3000/tcp': [{ HostPort: '3010' }], '8080/tcp': [{ HostPort: '8080' }] } },
            NetworkSettings: { Networks: { media_default: {} }, Ports: { '3000/tcp': [{ HostPort: '3010' }] } },
          })) as never,
          execInContainer: async (_name: string, argv: string[]) => {
            ran.push(argv);
            return { stdout: 'total 4\ndrwxr-xr-x 2 root root 4096 settings.json', stderr: '' };
          },
          composeUp: async (...a: unknown[]) => (ups.push(a[2]), 'recreated'),
        },
      });
      const { page, context } = await openPage(browser, own, w);
      try {
        await page.goto(own.url);
        await openStack(page, 'stack-16');
        const tools = page.getByRole('region', { name: 'Repair tools' });
        await tools.getByRole('button', { name: 'Check now' }).click();
        const why = tools.getByTestId('why-result');
        await why.getByText('Network: media_default').waitFor();
        assert.ok(await why.getByText('Port 3010 is open (to 3000/tcp inside).').isVisible());
        assert.ok(await why.getByText('Port 8080 is not open (to 8080/tcp inside).').isVisible());
        await tools.getByLabel('Command').fill('ls -la /config');
        await tools.getByRole('button', { name: 'Run', exact: true }).click();
        await tools.getByTestId('exec-result').getByText('Done in stack-16.').waitFor();
        assert.deepEqual(ran, [['sh', '-c', 'ls -la /config']]);
        await tools.scrollIntoViewIfNeeded();
        assert.equal(await sidewaysOverflow(page), 0);
        assert.deepEqual((await seriousA11y(page)).map((v) => a11yKey('repair-tools', v)), []);
        await shot(page, 'v021-repair-tools', w);

        await page.getByRole('button', { name: 'Rebuild' }).click();
        const ask = page.getByRole('alertdialog').or(page.getByRole('dialog', { name: 'Rebuild stack-16?' }));
        await ask.first().waitFor();
        await shot(page, 'v021-recreate-confirm', w);
        assert.deepEqual(ups, [], 'nothing runs before the answer');
        await ask.first().getByRole('button', { name: 'Rebuild' }).click();
        await page.getByText('Rebuilt stack-16.').first().waitFor();
        assert.deepEqual(ups, [{ recreate: true }]);

        own.db.updateStack('stack-18', { tags: ['protected'] }, { guardChecked: true });
        await page.goto(own.url);
        await openStack(page, 'stack-18');
        await tools.getByText('This stack is protected, so nobody can run commands in it.').waitFor();
        assert.equal(await tools.getByLabel('Command').isDisabled(), true);
        await tools.scrollIntoViewIfNeeded();
        await shot(page, 'v021-protected', w);

        await page.goto(own.url);
        await page.getByRole('button', { name: /^Agents/ }).first().click();
        const updateBox = page.getByText('Install the waiting update (backup first, rolled back if it fails)').first();
        await updateBox.scrollIntoViewIfNeeded({ timeout: 5000 });
        assert.ok(await updateBox.isVisible());
        await shot(page, 'v021-agents', w);
        assert.equal(await sidewaysOverflow(page), 0);
      } finally {
        await context.close();
        await own.close();
      }
    });

    // ---- X01: unsaved edits are never thrown away silently ----
    /** Opens stack-12's compose file and types a line into the editor; the file is now dirty. */
    async function dirtyCompose(page: Page, line: string): Promise<void> {
      await openStack(page, 'stack-12');
      await page.getByRole('button', { name: /^Settings files \(\d+\)/ }).click();
      await page.getByRole('button', { name: 'docker-compose.yml', exact: true }).first().click();
      const editor = page.locator('.cm-content');
      await editor.waitFor();
      await editor.click();
      await page.keyboard.press('Control+End');
      await page.keyboard.type(line);
    }

    it('X01: Escape on the sheet with unsaved edits asks first; Cancel keeps the text, Discard closes', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await dirtyCompose(page, '\n# unsaved x01');
        await page.getByTestId('files-dirty-dot').waitFor({ timeout: 4000 });
        await page.keyboard.press('Escape'); // X07: the first Escape in the editor only releases the keyboard (Tab leaves)
        await page.keyboard.press('Escape');
        const ask = page.getByRole('dialog', { name: /Discard unsaved changes/ });
        await ask.waitFor({ timeout: 4000 });
        assert.match(await ask.innerText(), /Discard unsaved changes to docker-compose\.yml\?/);
        await shot(page, 'x01-discard', w);
        await ask.getByRole('button', { name: 'Keep editing' }).click();
        await ask.waitFor({ state: 'detached' });
        assert.match(await page.locator('.cm-content').innerText(), /# unsaved x01/, 'the text is still in the editor');
        assert.equal(await page.getByRole('dialog', { name: 'stack-12', exact: true }).count(), 1, 'the sheet is still open');
        await page.locator('.cm-content').click();
        await page.keyboard.press('Escape');
        await page.keyboard.press('Escape');
        await ask.waitFor({ timeout: 4000 });
        await ask.getByRole('button', { name: 'Discard', exact: true }).click();
        await page.getByRole('dialog', { name: 'stack-12', exact: true }).waitFor({ state: 'detached' });
        const onDisk = fs.readFileSync(path.join(s.dir, 'stacks', 'stack-12', 'docker-compose.yml'), 'utf8');
        assert.doesNotMatch(onDisk, /unsaved x01/);
      } finally {
        await context.close();
      }
    });

    it('X01: clicking outside the sheet (to reach another stack) asks first, and Cancel keeps the text', async () => {
      if (w.width === 390) return; // the phone sheet covers the whole page: there is no outside to click
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await dirtyCompose(page, '\n# unsaved outside');
        await page.mouse.click(20, 450);
        const ask = page.getByRole('dialog', { name: /Discard unsaved changes/ });
        await ask.waitFor({ timeout: 4000 });
        await ask.getByRole('button', { name: 'Keep editing' }).click();
        assert.match(await page.locator('.cm-content').innerText(), /# unsaved outside/);
        assert.equal(await page.getByRole('dialog', { name: 'stack-12', exact: true }).count(), 1);
      } finally {
        await context.close();
      }
    });

    it('X01: a reload or close with unsaved edits fires the browser leave prompt; a saved file does not', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await dirtyCompose(page, '\n# unsaved leave');
        const prompt = page.waitForEvent('dialog', { timeout: 10000 });
        await page.close({ runBeforeUnload: true }); // returns at once; the leave prompt arrives as a dialog event
        const asked = await prompt;
        assert.equal(asked.type(), 'beforeunload');
        await asked.dismiss();
        assert.equal(page.isClosed(), false, 'dismissing the prompt keeps the page');
        await page.getByRole('button', { name: 'Save File (no restart)' }).click();
        await page.getByText('Saved docker-compose.yml').waitFor();
        const kinds: string[] = [];
        page.on('dialog', (d) => {
          kinds.push(d.type());
          void d.dismiss();
        });
        const closed = page.waitForEvent('close', { timeout: 10000 });
        await page.close({ runBeforeUnload: true });
        await closed;
        assert.deepEqual(kinds, [], 'nothing unsaved, no prompt');
      } finally {
        await context.close();
      }
    });

    it('X01: the probe, log pattern and runbook still save when Escape closes the sheet while one is focused', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await openStack(page, 'stack-20');
        await page.getByTestId('advanced-settings').getByText(/^Advanced settings/).click();
        const probe = page.getByPlaceholder('http://192.168.x.x:8080/health');
        const pattern = page.getByPlaceholder('FATAL|disk image malformed');
        const runbook = page.getByPlaceholder('Add upgrade hints or quirks for this stack...');
        await probe.fill('http://127.0.0.1:9/health');
        await pattern.fill('PANIC|oom');
        await runbook.fill('restart twice, then call me');
        await page.keyboard.press('Escape');
        await page.getByRole('dialog', { name: 'stack-20', exact: true }).waitFor({ state: 'detached' });
        await page.waitForFunction(() => document.body.innerText !== undefined);
        for (let i = 0; i < 30 && s.db.getStack('stack-20')?.runbook !== 'restart twice, then call me'; i++) await page.waitForTimeout(100);
        const st = s.db.getStack('stack-20');
        assert.equal(st?.httpProbeUrl, 'http://127.0.0.1:9/health');
        assert.equal(st?.logRegex, 'PANIC|oom');
        assert.equal(st?.runbook, 'restart twice, then call me');
      } finally {
        await context.close();
      }
    });

    // ---- X02: risky policy changes ask first ----
    it('X02: auto-all on a stateful stack asks (and says what changes); Cancel changes nothing; on a stateless stack it does not ask', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await openStack(page, 'stack-15');
        assert.equal(s.db.getStack('stack-15')?.tier, 'unassigned');
        await choice(page, 'auto-all').click();
        const ask = page.getByRole('dialog', { name: /auto-all/ });
        await ask.waitFor({ timeout: 4000 });
        assert.match(await ask.innerText(), /Major versions will install without asking/);
        await shot(page, 'x02-confirm-tier', w);
        await ask.getByRole('button', { name: 'Cancel' }).click();
        await ask.waitFor({ state: 'detached' });
        assert.equal(s.db.getStack('stack-15')?.tier, 'unassigned');
        await choice(page, 'auto-all').click();
        await ask.waitFor({ timeout: 4000 });
        await ask.getByRole('button', { name: /^Set auto-all/ }).click();
        await page.waitForFunction(() => document.body.innerText.includes('Saved as auto-all'));
        assert.equal(s.db.getStack('stack-15')?.tier, 'auto-all');
        await page.keyboard.press('Escape');
        await page.getByRole('dialog').waitFor({ state: 'detached' });

        await openStack(page, 'stack-16');
        await choice(page, 'auto-all').click();
        await page.waitForFunction(() => document.body.innerText.includes('Saved as auto-all'));
        assert.equal(s.db.getStack('stack-16')?.tier, 'auto-all');
        assert.equal(await page.getByRole('dialog', { name: /auto-all/ }).count(), 0, 'no question on a stateless stack');
      } finally {
        await context.close();
      }
    });

    it('X02: raising the agent level asks; lowering it does not', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await openStack(page, 'stack-22');
        assert.equal(s.db.getStack('stack-22')?.apiTier, 'L1');
        await choice(page, 'L3').click();
        const ask = page.getByRole('dialog', { name: /agent level/i });
        await ask.waitFor({ timeout: 4000 });
        await shot(page, 'x02-confirm-agent-level', w);
        await ask.getByRole('button', { name: 'Cancel' }).click();
        await ask.waitFor({ state: 'detached' });
        assert.equal(s.db.getStack('stack-22')?.apiTier, 'L1');
        await choice(page, 'L0').click();
        await page.waitForFunction(() => document.body.innerText.includes('capped at L0'));
        assert.equal(s.db.getStack('stack-22')?.apiTier, 'L0');
        assert.equal(await page.getByRole('dialog', { name: /agent level/i }).count(), 0);
      } finally {
        await context.close();
      }
    });

    it('X02: Bulk Policy opens with 0 selected and Apply disabled until something is set; the review line counts stateful stacks', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await page.getByRole('button', { name: 'Stacks', exact: true }).click();
        await openTools(page);
        await page.getByRole('button', { name: 'Bulk Policy' }).click();
        const dialog = page.getByRole('dialog', { name: /Bulk Stack Policy/ });
        await dialog.waitFor();
        assert.equal(await dialog.locator('input[type=checkbox]:checked').count(), 0);
        assert.ok(await dialog.getByText('Target Stacks (0/36)').isVisible());
        const apply = dialog.getByRole('button', { name: /^Apply to/ });
        assert.equal(await apply.isDisabled(), true);
        await dialog.getByText('stack-17', { exact: true }).click();
        await dialog.getByText('stack-18', { exact: true }).click();
        assert.equal(await apply.isDisabled(), true, 'stacks picked but nothing set: still disabled');
        await dialog.locator('select').nth(0).selectOption('auto-all');
        assert.equal(await apply.isDisabled(), false);
        assert.match(await dialog.getByTestId('bulk-review').innerText(), /2 stacks selected, 1 stateful/);
        await shot(page, 'x02-bulk-policy', w);
        await apply.click();
        const ask = page.getByRole('dialog', { name: /^Apply to 2 stacks/ });
        await ask.waitFor({ timeout: 4000 });
        assert.match(await ask.innerText(), /on 1 stack that keeps data/, 'singular when one stack keeps data');
        await shot(page, 'x02-confirm-bulk', w);
        await ask.getByRole('button', { name: 'Cancel' }).click();
        await ask.waitFor({ state: 'detached' });
        assert.notEqual(s.db.getStack('stack-17')?.tier, 'auto-all');
      } finally {
        await context.close();
      }
    });

    it('X02: after a tier or agent-level save a note sits beside the control with Undo, and Undo puts the old value back', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await openStack(page, 'stack-26');
        await choice(page, 'auto-minor').click();
        const tierNote = page.getByTestId('undo-tier');
        await tierNote.waitFor({ timeout: 4000 });
        assert.equal(s.db.getStack('stack-26')?.tier, 'auto-minor');
        await shot(page, 'x02-undo-tier', w);
        await tierNote.getByRole('button', { name: 'Undo' }).click();
        for (let i = 0; i < 40 && s.db.getStack('stack-26')?.tier !== 'unassigned'; i++) await page.waitForTimeout(100);
        assert.equal(s.db.getStack('stack-26')?.tier, 'unassigned', 'Undo restored the old tier');
        await tierNote.waitFor({ state: 'detached' });
        await choice(page, 'L0').click();
        const levelNote = page.getByTestId('undo-apiTier');
        await levelNote.waitFor({ timeout: 4000 });
        assert.equal(s.db.getStack('stack-26')?.apiTier, 'L0');
        await shot(page, 'x02-undo-level', w);
        await levelNote.getByRole('button', { name: 'Undo' }).click();
        await page.getByRole('dialog', { name: /agent level/i }).getByRole('button', { name: /^Raise to L1/ }).click(); // Undo raises the level, so it asks
        for (let i = 0; i < 40 && s.db.getStack('stack-26')?.apiTier !== 'L1'; i++) await page.waitForTimeout(100);
        assert.equal(s.db.getStack('stack-26')?.apiTier, 'L1', 'Undo restored the old agent level');
      } finally {
        await context.close();
      }
    });

    // ---- X04: an expired session and a slow or failing first load ----
    it('X04: when the session ends, the next click returns to the login page with the reason; signing in again works, and a second ending says it again', async () => {
      const { page, context, errors } = await openPage(browser, s, w);
      const found: string[] = [];
      try {
        await page.goto(s.url);
        await page.getByRole('button', { name: 'Stacks', exact: true }).click();
        for (const round of [1, 2]) {
          await context.clearCookies();
          await openTools(page);
          await page.getByRole('button', { name: 'Sync Docker Now' }).click();
          const notice = page.getByTestId('session-ended');
          await notice.waitFor({ timeout: 8000 });
          assert.match(await notice.innerText(), /Your session ended/);
          assert.equal(await page.getByRole('alert').filter({ hasText: 'Your session ended' }).count(), 1, 'announced to screen readers');
          if (round === 1) {
            await shot(page, 'x04-session-ended', w);
            for (const v of await seriousA11y(page)) found.push(a11yKey('login: session ended', v));
          }
          await page.getByLabel('Username').fill(ADMIN.username);
          await page.getByLabel('Password', { exact: true }).fill(ADMIN.password);
          await page.getByRole('button', { name: 'Sign In' }).click();
          await page.getByRole('button', { name: 'Stacks', exact: true }).waitFor();
          assert.equal(await page.getByTestId('session-ended').count(), 0, 'the message is gone once signed in');
          await page.getByRole('button', { name: 'Stacks', exact: true }).click();
        }
        assert.deepEqual(found, []);
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    });

    it('X04: no button stays frozen after a failed action: a refused Sync Docker Now leaves the lifecycle buttons usable', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await page.route('**/api/stacks/sync', (route) => route.fulfill({ status: 500, json: { error: 'Docker did not answer' } }));
        await page.getByRole('button', { name: 'Stacks', exact: true }).click();
        await openTools(page);
        await page.getByRole('button', { name: 'Sync Docker Now' }).click();
        await page.getByText('Docker did not answer').first().waitFor({ timeout: 8000 });
        assert.equal(await page.getByRole('button', { name: 'Sync Docker Now' }).isDisabled(), false, 'the sync button works again');
        await openStack(page, 'stack-16');
        assert.equal(await page.getByRole('button', { name: 'Restart', exact: true }).first().isDisabled(), false, 'the lifecycle buttons work');
      } finally {
        await context.close();
      }
    });

    it('X04: a slow first load shows a skeleton, and a failing one shows Retry that loads the app', async () => {
      const { page, context, errors } = await openPage(browser, s, w);
      const found: string[] = [];
      try {
        await page.route('**/api/overview', async (route) => {
          await new Promise((r) => setTimeout(r, 3000));
          await route.continue();
        });
        await page.goto(s.url);
        await page.getByTestId('loading-skeleton').waitFor({ timeout: 4000 });
        assert.equal(await page.getByTestId('load-error').count(), 0);
        await shot(page, 'x04-skeleton', w);
        for (const v of await seriousA11y(page)) found.push(a11yKey('skeleton', v));
        await page.getByRole('button', { name: 'Stacks', exact: true }).waitFor({ timeout: 10000 });
        await page.getByTestId('loading-skeleton').waitFor({ state: 'detached', timeout: 10000 });

        await page.unroute('**/api/overview');
        let failing = true;
        await page.route('**/api/overview', (route) => (failing ? route.fulfill({ status: 500, json: { error: 'down' } }) : route.continue()));
        await page.reload();
        const err = page.getByTestId('load-error');
        await err.waitFor({ timeout: 8000 });
        assert.match(await err.innerText(), /Could not load/);
        assert.equal(await page.getByTestId('loading-skeleton').count(), 0);
        await shot(page, 'x04-load-error', w);
        for (const v of await seriousA11y(page)) found.push(a11yKey('load error', v));
        failing = false;
        await err.getByRole('button', { name: 'Retry' }).click();
        await err.waitFor({ state: 'detached', timeout: 8000 });
        await page.getByText('escalated', { exact: false }).first().waitFor({ timeout: 8000 });
        assert.deepEqual(found, []);
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    });

    // ---- X05: failures stop looking like successes ----
    it('X05: a failed action is a red alert with no HTML tags, a next step, the raw text behind Show details, and a work-log row', async () => {
      const bad = await startServer({
        docker: {
          composeRestart: async () => {
            throw new Error('<html><body><h1>502 Bad Gateway</h1><p>proxy said no</p></body></html>');
          },
        },
      });
      const { page, context, errors } = await openPage(browser, bad, w);
      const found: string[] = [];
      try {
        await page.goto(bad.url);
        await openStack(page, 'stack-14');
        await page.getByRole('button', { name: 'Restart', exact: true }).first().click();
        const box = page.getByRole('dialog').getByRole('alert').filter({ hasText: '502 Bad Gateway' });
        await box.waitFor({ timeout: 8000 });
        assert.equal(await box.getAttribute('data-testid'), 'status-error');
        const visible = await box.innerText();
        assert.doesNotMatch(visible, /[<>]/, `no HTML tags in the visible text: ${visible}`);
        assert.match(visible, /try again/i, 'a next step');
        assert.match(visible, /Show details/);
        await box.getByText('Show details').click();
        assert.match(await box.innerText(), /proxy said no/);
        await shot(page, 'x05-error-alert', w);
        for (const v of await seriousA11y(page)) found.push(a11yKey('stack detail: error alert', v));
        const row = bad.db.listWorkLogs(50).find((l) => l.stackName === 'stack-14' && l.outcome === 'error');
        assert.ok(row, 'a work-log row with outcome error');
        assert.doesNotMatch(row.summary, /[<>]/);
        assert.equal(await page.getByRole('dialog').getByTestId('status-ok').count(), 0, 'a failure is never drawn as a success');
        assert.deepEqual(found, []);
        assert.deepEqual(errors.filter((e) => !/500/.test(e)), []);
      } finally {
        await context.close();
        await bad.close();
      }
    });

    it('X05: during a slow backup the button reads "Backing up…" and another stack\'s buttons still work', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await page.route('**/api/stacks/stack-05/backup', async (route) => {
          await new Promise((r) => setTimeout(r, 2500));
          await route.fulfill({ status: 200, json: { ok: true } }); // never reaches the shared server, so no real backup of stack-05
        });
        await openStack(page, 'stack-05');
        await page.getByTestId('more-actions').getByRole('button', { name: 'Back up now', exact: true }).click();
        const busyBtn = page.getByTestId('more-actions').getByRole('button', { name: 'Backing up…' });
        await busyBtn.waitFor({ timeout: 3000 });
        assert.equal(await busyBtn.isDisabled(), true);
        assert.equal(await page.getByRole('button', { name: 'Restart', exact: true }).first().isDisabled(), true, 'this stack\'s other controls wait');
        await shot(page, 'x05-backing-up', w);
        await page.keyboard.press('Escape');
        await openStack(page, 'stack-16');
        assert.equal(await page.getByRole('button', { name: 'Restart', exact: true }).first().isDisabled(), false, 'another stack is not frozen');
        assert.equal(await page.getByTestId('more-actions').getByRole('button', { name: 'Back up now', exact: true }).isDisabled(), false);
        assert.equal(await page.getByTestId('status-ok').count(), 0, 'the other stack does not show this stack\'s message');
        await page.keyboard.press('Escape');
        await openStack(page, 'stack-05');
        await page.getByTestId('more-actions').getByRole('button', { name: 'Back up now', exact: true }).and(page.locator(':enabled')).waitFor({ timeout: 8000 });
      } finally {
        await context.close();
      }
    });

    // ---- p17-safety r2 carried P3s ----
    it('a sync changes nothing: the fake Docker reports the seeded containers, so a stateful stack stays stateful', async () => {
      const fresh = await startServer();
      const { page, context } = await openPage(browser, fresh, w);
      try {
        const before = fresh.db.getStack('stack-19');
        assert.equal(before?.containers[0]?.mounts.length, 1, 'stack-19 is seeded stateful');
        const shape = () => JSON.stringify(fresh.db.listStacks().map((x) => [x.name, x.containers.map((c) => [c.name, c.mounts.length])]));
        const shapeBefore = shape();
        await page.goto(fresh.url);
        const status = await page.evaluate(async () => (await fetch('/api/stacks/sync', { method: 'POST', credentials: 'include' })).status);
        assert.equal(status, 200);
        const after = fresh.db.getStack('stack-19');
        assert.equal(after?.containers.length, 1, 'the sync kept its container');
        assert.equal(after?.containers[0]?.mounts.length, 1, 'and its volume');
        assert.equal(shape(), shapeBefore, 'every stack has the same containers and volumes after the sync');
        await openStack(page, 'stack-19');
        await page.getByRole('dialog').getByText(/it has a database/).waitFor({ timeout: 8000 });
      } finally {
        await context.close();
        await fresh.close();
      }
    });

    it('a tier save says "Saved as" once, and its Undo note goes when the tier is changed by something else', async () => {
      const fresh = await startServer();
      const { page, context } = await openPage(browser, fresh, w);
      try {
        await page.goto(fresh.url);
        await openStack(page, 'stack-28');
        await choice(page, 'auto-minor').click();
        const note = page.getByTestId('undo-tier');
        await note.waitFor({ timeout: 4000 });
        await page.waitForTimeout(500);
        const text = await page.evaluate(() => document.body.innerText);
        assert.equal(text.split('Saved as auto-minor').length - 1, 1, 'the sentence is on screen once (the note beside the control, not the top banner too)');
        // the API changes the tier behind the page's back; the page hears of it on its event stream
        await page.evaluate(() => fetch('/api/stacks/stack-28', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tier: 'pinned' }), credentials: 'include' }));
        await note.waitFor({ state: 'detached', timeout: 8000 });
        assert.equal(fresh.db.getStack('stack-28')?.tier, 'pinned', 'nothing was undone by itself');
      } finally {
        await context.close();
        await fresh.close();
      }
    });

    it('the saved note with its Undo survives a newer refresh that overtakes the save\'s own', async () => {
      const fresh = await startServer();
      const { page, context } = await openPage(browser, fresh, w);
      try {
        await page.goto(fresh.url);
        await openStack(page, 'stack-32');
        // every stack list answers late, so a second refresh can start while the save still waits for its own
        await page.route('**/api/stacks', async (route) => {
          await new Promise((done) => setTimeout(done, 600));
          await route.continue();
        });
        const own = page.waitForResponse((res) => res.request().method() === 'PATCH' && res.url().endsWith('/stack-32'));
        await choice(page, 'L0').click();
        await own;
        await page.waitForTimeout(200);
        await page.evaluate(() => fetch('/api/stacks/stack-28', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tier: 'pinned' }), credentials: 'include' }));
        await page.getByTestId('undo-apiTier').waitFor({ timeout: 5000 });
        await page.waitForTimeout(1000);
        assert.equal(await page.getByTestId('undo-apiTier').count(), 1, 'the note stays');
      } finally {
        await context.close();
        await fresh.close();
      }
    });

    it('Undo that raises the agent level asks first; Cancel keeps the lower level and the note', async () => {
      const fresh = await startServer();
      const { page, context } = await openPage(browser, fresh, w);
      try {
        await page.goto(fresh.url);
        await openStack(page, 'stack-32');
        assert.equal(fresh.db.getStack('stack-32')?.apiTier, 'L1');
        await choice(page, 'L0').click();
        const note = page.getByTestId('undo-apiTier');
        await note.waitFor({ timeout: 4000 });
        await note.getByRole('button', { name: 'Undo' }).click();
        const ask = page.getByRole('dialog', { name: /agent level/i });
        await ask.waitFor({ timeout: 4000 });
        await shot(page, 'p17-undo-raises-level', w);
        await ask.getByRole('button', { name: 'Cancel' }).click();
        await ask.waitFor({ state: 'detached' });
        assert.equal(fresh.db.getStack('stack-32')?.apiTier, 'L0', 'Cancel changed nothing');
        assert.equal(await note.count(), 1, 'the note stays');
        await note.getByRole('button', { name: 'Undo' }).click();
        await ask.getByRole('button', { name: /^Raise to L1/ }).click();
        for (let i = 0; i < 40 && fresh.db.getStack('stack-32')?.apiTier !== 'L1'; i++) await page.waitForTimeout(100);
        assert.equal(fresh.db.getStack('stack-32')?.apiTier, 'L1');
      } finally {
        await context.close();
        await fresh.close();
      }
    });

    it('Undo that restores auto-all on a stateful stack asks first; Cancel keeps the other tier and the note', async () => {
      const fresh = await startServer();
      const { page, context } = await openPage(browser, fresh, w);
      try {
        await page.goto(fresh.url);
        await openStack(page, 'stack-15');
        const ask = page.getByRole('dialog', { name: /auto-all/ });
        await choice(page, 'auto-all').click();
        await ask.getByRole('button', { name: /^Set auto-all/ }).click();
        await page.waitForFunction(() => document.body.innerText.includes('Saved as auto-all'));
        await choice(page, 'auto-minor').click();
        const note = page.getByTestId('undo-tier');
        await note.waitFor({ timeout: 4000 });
        for (let i = 0; i < 40 && fresh.db.getStack('stack-15')?.tier !== 'auto-minor'; i++) await page.waitForTimeout(100);
        assert.equal(fresh.db.getStack('stack-15')?.tier, 'auto-minor');
        await note.getByRole('button', { name: 'Undo' }).click();
        await ask.waitFor({ timeout: 4000 });
        await ask.getByRole('button', { name: 'Cancel' }).click();
        await ask.waitFor({ state: 'detached' });
        assert.equal(fresh.db.getStack('stack-15')?.tier, 'auto-minor', 'Cancel changed nothing');
        assert.equal(await note.count(), 1, 'the note stays');
        await note.getByRole('button', { name: 'Undo' }).click();
        await ask.getByRole('button', { name: /^Set auto-all/ }).click();
        for (let i = 0; i < 40 && fresh.db.getStack('stack-15')?.tier !== 'auto-all'; i++) await page.waitForTimeout(100);
        assert.equal(fresh.db.getStack('stack-15')?.tier, 'auto-all');
      } finally {
        await context.close();
        await fresh.close();
      }
    });

    it('X04: a session that ends on Settings, then a new sign-in, shows none of the old data', async () => {
      const fresh = await startServer();
      const { page, context } = await openPage(browser, fresh, w);
      try {
        await page.goto(fresh.url);
        await page.getByRole('button', { name: 'Settings', exact: true }).click();
        await page.getByRole('heading', { name: /^Settings$/ }).waitFor();
        await context.clearCookies();
        // the page may notice by itself (its event stream) before the click; either way the notice must appear
        await page.getByRole('button', { name: 'Stacks', exact: true }).click({ timeout: 3000 }).catch(() => undefined);
        await openTools(page);
        await page.getByRole('button', { name: 'Sync Docker Now' }).click({ timeout: 3000 }).catch(() => undefined);
        await page.getByTestId('session-ended').waitFor({ timeout: 8000 });
        await page.getByLabel('Username').fill(ADMIN.username);
        await page.getByLabel('Password', { exact: true }).fill(ADMIN.password);
        await page.getByRole('button', { name: 'Sign In' }).click();
        await page.getByRole('button', { name: 'Stacks', exact: true }).waitFor();
        await shot(page, 'x04-session-ended-then-signin', w);
        // back on the first tab; the old session's Settings are not shown
        assert.equal(await page.getByRole('heading', { name: /^Settings$/ }).count(), 0, 'not on Settings');
        await page.getByText('Fleet Health', { exact: true }).waitFor({ timeout: 8000 });
        assert.equal(await page.getByRole('button', { name: 'Overview', exact: true }).evaluate((el) => el.className.split(' ').includes('bg-primary/15')), true, 'Overview is the active tab');
        assert.equal(await page.getByRole('button', { name: 'Sync Docker Now' }).count(), 0, 'the Stacks screen is not shown');
        assert.equal(await page.getByTestId('session-ended').count(), 0);
      } finally {
        await context.close();
        await fresh.close();
      }
    });

    it('X01: a stack that disappears while its files have unsaved edits keeps the sheet and the text, with a notice', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await dirtyCompose(page, '\n# unsaved gone');
        await page.getByTestId('files-dirty-dot').waitFor({ timeout: 4000 });
        await page.route('**/api/stacks', async (route) => {
          if (route.request().method() !== 'GET') return route.continue();
          const res = await route.fetch();
          const body = (await res.json()) as { stacks: Array<{ name: string }> };
          await route.fulfill({ response: res, json: { ...body, stacks: body.stacks.filter((x) => x.name !== 'stack-12') } });
        });
        // a plain note saved on another stack makes the server announce a change without touching what Docker reports (a sync would reset every stack for the tests after this one)
        await page.evaluate(() => fetch('/api/stacks/stack-13', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ runbook: 'touched' }), credentials: 'include' }));
        await page.getByTestId('stack-gone').waitFor({ timeout: 8000 });
        assert.match(await page.getByTestId('stack-gone').innerText(), /This stack is gone; copy your edits/);
        assert.match(await page.locator('.cm-content').innerText(), /# unsaved gone/, 'the text is still in the editor');
        await shot(page, 'x01-stack-gone', w);
      } finally {
        await context.close();
      }
    });

    it('X03: Remove leftovers asks first and does nothing on Cancel; Remove leftovers then runs', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await openStack(page, 'stack-16');
        const since = s.docker.calls.length;
        await page.getByRole('button', { name: 'Remove leftovers' }).click();
        const ask = page.getByRole('dialog', { name: /^Remove leftovers of stack-16/ });
        await ask.waitFor({ timeout: 4000 });
        await shot(page, 'x03-confirm-orphans', w);
        await ask.getByRole('button', { name: 'Cancel' }).click();
        await ask.waitFor({ state: 'detached' });
        await page.waitForTimeout(300);
        assert.ok(!s.docker.calls.slice(since).some((c) => c.method === 'composeCleanOrphans'));
        await page.getByRole('button', { name: 'Remove leftovers' }).click();
        await ask.getByRole('button', { name: 'Remove leftovers' }).click();
        for (let i = 0; i < 40 && !s.docker.calls.slice(since).some((c) => c.method === 'composeCleanOrphans'); i++) await page.waitForTimeout(100);
        assert.ok(s.docker.calls.slice(since).some((c) => c.method === 'composeCleanOrphans'), 'confirming runs it');
      } finally {
        await context.close();
      }
    });

    it('X03: deleting a template or a label macro asks first, and does nothing on Cancel', async () => {
      const template = s.db.saveTemplate({ name: `Cancel me ${w.width}`, description: 'x', composeYaml: 'services:\n  a:\n    image: busybox:1.36\n' });
      const macro = s.db.saveLabelMacro({ name: `Cancel macro ${w.width}`, action: 'set', entries: ['a.b=c'] });
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await page.getByRole('button', { name: 'Stacks', exact: true }).click();
        await page.getByRole('button', { name: 'New Stack' }).click();
        await page.getByTitle('Delete custom template').last().click();
        const askT = page.getByRole('dialog', { name: /^Delete template/ });
        await askT.waitFor({ timeout: 4000 });
        await askT.getByRole('button', { name: 'Cancel' }).click();
        await askT.waitFor({ state: 'detached' });
        assert.ok(s.db.listTemplates().some((t) => t.id === template.id), 'the template is still there');
        await page.keyboard.press('Escape');
        await page.getByRole('dialog').waitFor({ state: 'detached' });
        await openTools(page);
        await page.getByRole('button', { name: 'Label Macros' }).click();
        await page.getByRole('button', { name: `Delete macro ${macro.name}` }).click();
        const askM = page.getByRole('dialog', { name: /^Delete macro/ });
        await askM.waitFor({ timeout: 4000 });
        await askM.getByRole('button', { name: 'Cancel' }).click();
        await askM.waitFor({ state: 'detached' });
        assert.ok(s.db.listLabelMacros().some((m) => m.id === macro.id), 'the macro is still there');
        await page.getByRole('button', { name: `Delete macro ${macro.name}` }).click();
        await askM.getByRole('button', { name: 'Delete macro' }).click();
        for (let i = 0; i < 40 && s.db.listLabelMacros().some((m) => m.id === macro.id); i++) await page.waitForTimeout(100);
        assert.ok(!s.db.listLabelMacros().some((m) => m.id === macro.id), 'confirming deletes it');
      } finally {
        await context.close();
      }
    });

    // ---- X03: one confirm dialog for every destructive action; Cancel does nothing ----
    const dockerCalls = (since: number) => s.docker.calls.slice(since).map((c) => c.method);

    for (const [label, action, titleRe] of [
      ['Stop', 'composeStop', /^Stop stack-16/],
      ['Remove, keep data', 'composeDown', /^Remove stack-16, keep its data/],
    ] as const) {
      it(`X03: ${label} opens the confirm dialog and does nothing on Cancel`, async () => {
        const { page, context } = await openPage(browser, s, w);
        try {
          await page.goto(s.url);
          await openStack(page, 'stack-16');
          const since = s.docker.calls.length;
          await page.getByRole('group', { name: 'Dangerous actions' }).getByRole('button', { name: label, exact: true }).click();
          const ask = page.getByRole('dialog', { name: titleRe });
          await ask.waitFor({ timeout: 4000 });
          await shot(page, `x03-confirm-${action}`, w);
          await ask.getByRole('button', { name: 'Cancel' }).click();
          await ask.waitFor({ state: 'detached' });
          await page.waitForTimeout(300);
          assert.ok(!dockerCalls(since).includes(action), `${action} was not called`);
        } finally {
          await context.close();
        }
      });
    }

    it('X03: Restore shows the date, size and "replaces current data", and does nothing on Cancel', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await openStack(page, 'stack-05');
        const since = s.docker.calls.length;
        await page.getByRole('button', { name: 'Restore', exact: true }).click();
        const ask = page.getByRole('dialog', { name: /Restore backup/ });
        await ask.waitFor({ timeout: 4000 });
        const text = await ask.innerText();
        assert.equal((text.match(/replaces current data/g) ?? []).length, 1, 'said once, not twice');
        assert.match(text, /4\.0 KB/);
        assert.match(text, new RegExp(String(new Date().getFullYear())), 'the backup date');
        await shot(page, 'x03-confirm-restore', w);
        await ask.getByRole('button', { name: 'Cancel' }).click();
        await ask.waitFor({ state: 'detached' });
        await page.waitForTimeout(300);
        assert.deepEqual(dockerCalls(since), []);
        assert.equal(await page.getByText(/Restored backup/).count(), 0);
      } finally {
        await context.close();
      }
    });

    it('X03: revoking a key opens the confirm dialog and does nothing on Cancel; Revoke then revokes', async () => {
      const key = s.db.createOperatorApiKey({ name: `ci-bot-${w.width}`, scope: 'read', allowEnvAccess: false });
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await page.getByRole('button', { name: 'Settings', exact: true }).click();
        const revoke = page.getByRole('button', { name: 'Revoke', exact: true });
        await revoke.click();
        const ask = page.getByRole('dialog', { name: /Revoke/ });
        await ask.waitFor({ timeout: 4000 });
        assert.match(await ask.innerText(), new RegExp(`ci-bot-${w.width}`));
        await shot(page, 'x03-confirm-revoke', w);
        await ask.getByRole('button', { name: 'Cancel' }).click();
        await ask.waitFor({ state: 'detached' });
        assert.equal(s.db.listOperatorApiKeys().find((k) => k.id === key.record.id)?.revokedAt ?? null, null);
        await revoke.click();
        await ask.getByRole('button', { name: /^Revoke key/ }).click();
        for (let i = 0; i < 30 && !s.db.listOperatorApiKeys().find((k) => k.id === key.record.id)?.revokedAt; i++) await page.waitForTimeout(100);
        assert.ok(s.db.listOperatorApiKeys().find((k) => k.id === key.record.id)?.revokedAt, 'revoked after the confirm');
      } finally {
        await context.close();
      }
    });

    it('X03: deleting an image, and deleting all dangling layers, ask first and do nothing on Cancel; the question dialogs pass axe', async () => {
      const images = [
        { id: `sha256:${'a'.repeat(64)}`, repoTags: ['busybox:1.35'], repoDigests: [], sizeBytes: 1234567, createdAt: new Date().toISOString() },
        { id: `sha256:${'b'.repeat(64)}`, repoTags: [], repoDigests: [], sizeBytes: 7654321, createdAt: new Date().toISOString() },
      ];
      let volumes = ['c', 'd'].map((c) => ({ name: c.repeat(64), sizeBytes: 90_000_000, createdAt: new Date().toISOString() }));
      const fresh = await startServer({
        docker: {
          listImages: async () => images, removeImage: async () => 'removed', pruneDanglingImages: async () => 'pruned',
          listOrphanVolumes: async () => volumes,
          removeVolume: async (name) => { volumes = volumes.filter((v) => v.name !== name); },
        },
      });
      const { page, context, errors } = await openPage(browser, fresh, w);
      const found: string[] = [];
      try {
        await page.goto(fresh.url);
        await openStack(page, 'stack-16');
        await page.getByRole('button', { name: /^Images \(\d+\) & Logs/ }).click();
        const since = fresh.docker.calls.length;
        await page.getByRole('button', { name: 'Delete image busybox:1.35' }).click();
        const ask = page.getByRole('dialog', { name: /Delete image/ });
        await ask.waitFor({ timeout: 4000 });
        await shot(page, 'x03-confirm-image-delete', w);
        for (const v of await seriousA11y(page)) found.push(a11yKey('dialog confirm-image-delete', v));
        await ask.getByRole('button', { name: 'Cancel' }).click();
        await ask.waitFor({ state: 'detached' });
        assert.ok(!fresh.docker.calls.slice(since).some((c) => c.method === 'removeImage'));
        await page.keyboard.press('Escape');
        await page.getByRole('dialog').waitFor({ state: 'detached' });

        await openTools(page);
        await page.getByRole('button', { name: 'Host Images' }).click();
        await page.getByRole('button', { name: /^Dangling/ }).click();
        await page.getByRole('button', { name: /^Delete All Dangling/ }).click();
        const askAll = page.getByRole('dialog', { name: /dangling/i });
        await askAll.waitFor({ timeout: 4000 });
        await shot(page, 'x03-confirm-dangling', w);
        for (const v of await seriousA11y(page)) found.push(a11yKey('dialog confirm-dangling', v));
        await askAll.getByRole('button', { name: 'Cancel' }).click();
        await askAll.waitFor({ state: 'detached' });
        assert.ok(!fresh.docker.calls.slice(since).some((c) => c.method === 'pruneDanglingImages'));
        await page.keyboard.press('Escape');
        await page.getByRole('dialog').waitFor({ state: 'detached' });

        // Orphan volumes: Cancel removes nothing; Delete removes the one asked for and the list reloads without it.
        await openTools(page);
        await page.getByRole('button', { name: 'Orphan Volumes' }).click();
        await page.getByRole('button', { name: /^Delete All \(2\)/ }).click();
        const askVolumes = page.getByRole('dialog', { name: /Delete all 2 orphan volumes/ });
        await askVolumes.waitFor({ timeout: 4000 });
        await shot(page, 'x03-confirm-orphan-volumes', w);
        for (const v of await seriousA11y(page)) found.push(a11yKey('dialog confirm-orphan-volumes', v));
        await askVolumes.getByRole('button', { name: 'Cancel' }).click();
        await askVolumes.waitFor({ state: 'detached' });
        assert.equal(volumes.length, 2);
        await page.getByRole('button', { name: `Delete volume ${'c'.repeat(12)}` }).click();
        await page.getByRole('dialog', { name: /Delete volume c/ }).getByRole('button', { name: 'Delete volume' }).click();
        await page.getByRole('dialog', { name: 'Orphan Volumes (1)' }).waitFor({ timeout: 4000 });
        assert.deepEqual(volumes.map((v) => v.name), ['d'.repeat(64)]);
      } finally {
        await context.close();
        await fresh.close();
      }
      assert.deepEqual(found, []);
      assert.deepEqual(errors, []);
    });

    it('every view fits the window (no sideways scroll) and has no serious accessibility violation', async () => {
      const { page, context, errors } = await openPage(browser, s, w);
      const problems: string[] = [];
      const found: string[] = [];
      try {
        await page.goto(s.url);
        await page.getByRole('button', { name: 'Stacks', exact: true }).waitFor();
        const views = ['Overview', 'Stacks', 'Queue & Work Log', 'Agents & API', 'Settings', 'Docs'];
        for (const view of views) {
          await page.getByRole('button', { name: view, exact: true }).click();
          await page.waitForTimeout(600);
          await shot(page, `view-${view.toLowerCase().replace(/[^a-z]+/g, '-')}`, w);
          const over = await sidewaysOverflow(page);
          if (over > 0) problems.push(`${view}: ${over}px of sideways scroll`);
          for (const v of await seriousA11y(page)) found.push(a11yKey(view, v));
        }
        await openStack(page, 'stack-16');
        await page.waitForTimeout(400);
        const over = await sidewaysOverflow(page);
        if (over > 0) problems.push(`stack detail: ${over}px of sideways scroll`);
        for (const v of await seriousA11y(page)) found.push(a11yKey('stack detail', v));
      } finally {
        await context.close();
      }
      assert.deepEqual(problems, []);
      assert.deepEqual(found.sort(), [...KNOWN_A11Y, ...(w.width === 390 ? KNOWN_A11Y_PHONE : [])].sort(), 'axe critical/serious findings vs the known list');
      assert.deepEqual(errors, []);
    });

    it('every dialog that opens without Docker or the network: screenshot, no sideways scroll, axe findings are the known ones', async () => {
      s.db.saveTemplate({ name: `House template ${w.width}`, description: 'scan', composeYaml: 'services:\n  a:\n    image: busybox:1.36\n' });
      s.db.saveLabelMacro({ name: `Macro ${w.width}`, action: 'set', entries: ['a.b=c'] });
      s.db.addWorkLog({ queueId: null, stackName: 'stack-04', actor: 'quietus', provider: null, outcome: 'error', summary: 'Scan work-log row', details: 'a detail line' });
      const { page, context, errors } = await openPage(browser, s, w);
      const found: string[] = [];
      const problems: string[] = [];
      /** Opens one dialog with `open`, waits for its title, looks at it, closes it with Escape. */
      const look = async (name: string, title: RegExp, open: () => Promise<void>): Promise<void> => {
        await open();
        const dialog = page.getByRole('dialog', { name: title });
        await dialog.waitFor({ timeout: 8000 }).catch(async (e: unknown) => {
          const open = await page.getByRole('dialog').evaluateAll((els) => els.map((el) => (el as HTMLElement).innerText.slice(0, 1800)));
          const t = s.db.getStack('stack-21');
          const pressed = await page.getByRole('button', { name: 'auto-all', exact: true }).evaluateAll((els) => els.map((el) => (el as HTMLElement).className.slice(0, 40)));
          throw new Error(`${name}: no dialog matching ${title}; open dialogs: ${JSON.stringify(open)}; tier ${t?.tier} tags ${t?.tags}; buttons ${JSON.stringify(pressed)}; ${String(e).slice(0, 80)}`);
        });
        await page.waitForTimeout(400);
        await shot(page, `dialog-${name}`, w);
        const over = await sidewaysOverflow(page);
        if (over > 0) problems.push(`${name}: ${over}px of sideways scroll`);
        for (const v of await seriousA11y(page)) found.push(a11yKey(`dialog ${name}`, v));
        await page.keyboard.press('Escape');
        await dialog.waitFor({ state: 'hidden' });
      };
      try {
        await page.goto(s.url);
        await page.getByRole('button', { name: 'Stacks', exact: true }).waitFor();
        await page.getByRole('button', { name: 'Overview', exact: true }).click();
        for (const [name, card, title] of [
          ['overview-health', /^Fleet Health/, /Fleet Health Breakdown/],
          ['overview-updates', /^Pending Updates/, /Pending Updates/],
          ['overview-queue', /^Active Queue/, /Active Work Queue/],
          ['overview-backups', /^Backup Snapshots/, /Stored Backup Snapshots/],
        ] as const) {
          // X07: the cards are buttons
          await look(name, title, () => page.getByRole('button', { name: card }).first().click());
        }
        // X09: the work-log dialog (a log row is a button; the row was seeded before the page loaded)
        await page.getByRole('button', { name: 'Queue & Work Log', exact: true }).click();
        await look('queue-work-log', /stack-04: Work Log Event/, () => page.getByRole('button', { name: /Scan work-log row/ }).first().click());
        await page.getByRole('button', { name: 'Overview', exact: true }).click();
        await page.getByRole('button', { name: 'Stacks', exact: true }).click();
        await look('new-stack', /Create New Compose Stack/, () => page.getByRole('button', { name: 'New Stack' }).click());
        await look('host-images', /Host Docker Images/, async () => (await openTools(page), page.getByRole('button', { name: 'Host Images' }).click()));
        await look('orphan-volumes', /Orphan Volumes \(2\)/, async () => (await openTools(page), page.getByRole('button', { name: 'Orphan Volumes' }).click()));
        await look('label-macros', /Compose Label Macros/, async () => (await openTools(page), page.getByRole('button', { name: 'Label Macros' }).click()));
        await page.getByRole('button', { name: 'New Stack' }).click();
        await look('confirm-template', /^Delete template/, () => page.getByTitle('Delete custom template').first().click());
        await page.keyboard.press('Escape');
        await page.getByRole('dialog').waitFor({ state: 'detached' });
        await openTools(page);
        await page.getByRole('button', { name: 'Label Macros' }).click();
        await look('confirm-macro', /^Delete macro/, () => page.getByRole('button', { name: /^Delete macro/ }).first().click());
        await page.keyboard.press('Escape');
        await page.getByRole('dialog').waitFor({ state: 'detached' });
        await look('bulk-policy', /Bulk Stack Policy/, async () => (await openTools(page), page.getByRole('button', { name: 'Bulk Policy' }).click()));
        await openStack(page, 'stack-16');
        await look('purge', /^Delete stack-16/, () => page.getByRole('button', { name: 'Delete app...' }).click());
        await look('confirm-stop', /^Stop stack-16/, () => page.getByRole('group', { name: 'Dangerous actions' }).getByRole('button', { name: 'Stop', exact: true }).click());
        await look('confirm-down', /^Remove stack-16, keep its data/, () => page.getByRole('group', { name: 'Dangerous actions' }).getByRole('button', { name: 'Remove, keep data', exact: true }).click());
        await look('confirm-orphans', /^Remove leftovers of stack-16/, () => page.getByRole('button', { name: 'Remove leftovers' }).click());
        await page.getByRole('button', { name: /^Images \(\d+\) & Logs/ }).click();
        await look('logs-expanded', /Container Logs: stack-16/, () => page.getByRole('button', { name: 'Expand' }).click());
        const closeSheet = async (): Promise<void> => {
          await page.keyboard.press('Escape');
          await page.getByRole('dialog').waitFor({ state: 'detached' });
        };
        await closeSheet();
        await openStack(page, 'stack-05');
        await look('confirm-restore', /Restore backup/, () => page.getByRole('button', { name: 'Restore', exact: true }).click());
        await closeSheet();
        await openStack(page, 'stack-21');
        assert.equal(s.db.getStack('stack-21')?.tier, 'unassigned', 'stack-21 starts unassigned');
        await page.getByRole('dialog').getByText(/it has a database/).waitFor({ timeout: 8000 }); // the question is asked only once the sheet knows the stack keeps data
        await look('confirm-tier', /auto-all/, () => choice(page, 'auto-all').click());
        await look('confirm-agent-level', /agent level/i, () => choice(page, 'L3').click());
        await closeSheet();
        await openTools(page);
        await page.getByRole('button', { name: 'Bulk Policy' }).click();
        const bulk = page.getByRole('dialog', { name: /Bulk Stack Policy/ });
        await bulk.waitFor();
        await bulk.getByText('stack-21', { exact: true }).click();
        await bulk.locator('select').nth(0).selectOption('auto-all');
        await look('confirm-bulk', /^Apply to 1 stack/, () => bulk.getByRole('button', { name: /^Apply to/ }).click());
        await page.keyboard.press('Escape');
        await bulk.waitFor({ state: 'detached' });
        s.db.updateStack('stack-08', { tags: ['protected'] });
        await page.reload();
        await openStack(page, 'stack-08');
        await look('confirm-name', /stack-08 is protected/, () => page.getByRole('group', { name: 'Dangerous actions' }).getByRole('button', { name: 'Stop', exact: true }).click());
        await closeSheet();
        // X09: the release notes and the approval screen of a costly update (the answers are faked: no network, no Docker)
        await page.route('**/api/stacks/stack-03/release-notes*', (route) =>
          route.fulfill({ json: { preview: { repo: 'example/app', tag: '17', url: 'https://example.com/r', publishedAt: null, breakingFlags: ['Config format changed'], body: '## 17\n\nA long line of notes.' } } }),
        );
        await page.route('**/api/stacks/stack-03/update', (route) => route.fulfill({ status: 409, json: { error: 'This update needs your approval.', needsApproval: true, recipeId: 'recipe-scan' } }));
        await page.route('**/api/stacks/stack-03/recipes/recipe-scan', (route) =>
          route.fulfill({ json: { id: 'recipe-scan', recipe: { steps: [{ type: 'wait-healthy', service: 'stack-03', maxS: 60 }], costs: ['The database is down for about a minute.'], provenAgainst: null } } }),
        );
        // p17 (b): one finished rehearsal, so the report drawer opens and axe scans it
        const rehearsal = {
          id: 'rehearsal-scan', stack: 'stack-03', service: 'stack-03', oldDigest: 'sha256:aaaa1111', newDigest: 'sha256:bbbb2222', network: 'sealed',
          result: 'passed with notes', reasons: ['One restart'], startedAt: new Date(Date.now() - 60_000).toISOString(), finishedAt: new Date().toISOString(),
          report: {
            result: 'passed with notes', reasons: ['One restart'], summary: ['The copy started and stayed healthy.'],
            services: [{ service: 'stack-03', settleS: 4, restarts: 1, newErrors: ['connection refused once'] }],
            mounts: [{ svc: 'stack-03', target: '/var/lib/data', cls: 'copied' }], data: 'not proven',
          },
        };
        await page.route('**/api/stacks/stack-03/rehearsals', (route) => route.fulfill({ json: { rehearsals: [rehearsal] } }));
        await openStack(page, 'stack-03');
        await look('release-notes', /^Release Notes: stack-03/, () => page.getByRole('button', { name: 'What is new', exact: true }).click());
        await look('rehearsal-drawer', /^Rehearsal of stack-03/, () => page.getByTestId('rehearsal-badge').click());
        await look('recipe-approval', /^Approve the update of/, () => page.getByTestId('update-button').click());
        await closeSheet();
        await openStack(page, 'stack-12');
        await page.getByRole('button', { name: /^Settings files \(\d+\)/ }).click();
        await page.getByRole('button', { name: 'docker-compose.yml', exact: true }).first().click();
        await page.locator('.cm-content').click();
        await page.keyboard.type('\n# scan');
        await look('confirm-discard', /Discard unsaved changes/, async () => {
          await page.keyboard.press('Escape');
          await page.keyboard.press('Escape');
        });
        await page.keyboard.press('Escape');
        await page.keyboard.press('Escape');
        await page.getByRole('dialog', { name: /Discard unsaved changes/ }).waitFor();
        await page.getByRole('button', { name: 'Discard', exact: true }).click();
      } finally {
        await context.close();
      }
      assert.deepEqual(problems, []);
      assert.deepEqual(found.sort(), [...(KNOWN_A11Y_DIALOGS[w.width] ?? [])].sort(), 'axe critical/serious findings in dialogs vs the known list');
      assert.deepEqual(errors, []);
    });

    it('a held update with an earlier rehearsal: both badges stay inside the container row', async () => {
      const { page, context } = await openPage(browser, s, w);
      const pending = s.db.getStack('stack-03')!.pendingUpdate!;
      const recipeHold = { reason: 'recipe is a draft no rehearsal has proven yet (it names web)', wayOut: ['rehearse' as const, 'delete' as const], at: new Date().toISOString() };
      s.db.updateStack('stack-03', { pendingUpdate: { ...pending, digest: `sha256:${'c'.repeat(64)}`, recipeHold } });
      const at = new Date().toISOString();
      const run = {
        id: 'held-1', stack: 'stack-03', service: 'stack-03', oldDigest: 'sha256:aaaa1111', newDigest: 'sha256:aaaa1111', network: 'sealed', result: 'passed with notes', reasons: [], startedAt: at, finishedAt: at,
        report: { result: 'passed with notes', reasons: [], summary: [], services: [], mounts: [], data: 'not proven', sameImage: true, recipeId: 'abcd1234ef' },
      };
      try {
        await page.route('**/api/stacks/stack-03/rehearsals', (route) => route.fulfill({ json: { rehearsals: [run] } }));
        await page.goto(s.url);
        await openStack(page, 'stack-03');
        for (const id of ['recipe-hold', 'rehearsal-badge']) {
          const badge = page.getByTestId(id);
          await badge.waitFor();
          const m = await badge.evaluate((el) => ({ right: el.getBoundingClientRect().right, row: el.closest('.rounded-md.border.px-3')!.getBoundingClientRect().right, cut: el.scrollWidth - el.clientWidth }));
          assert.ok(m.right <= m.row, `${id} ends at ${m.right}, its row at ${m.row}`);
          assert.ok(m.cut <= 1, `the text of ${id} runs ${m.cut} px out of it`);
        }
        await page.getByTestId('recipe-hold').scrollIntoViewIfNeeded();
        await shot(page, 'held-update', w);
      } finally {
        s.db.updateStack('stack-03', { pendingUpdate: pending });
        await context.close();
      }
    });

    it('0.2.2: Rehearse while rehearsals are off says so on the row, and Settings has the folder with its refusal', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await openStack(page, 'stack-03');
        await page.getByTestId('rehearse-button').first().click();
        const why = page.getByTestId('rehearsal-why').first();
        await why.waitFor();
        assert.match(await why.innerText(), /rehearsals are off: no rehearsal folder is set \(Settings, Rehearsed updates\)/);
        assert.ok(await why.evaluate((el) => el.scrollWidth - el.clientWidth <= 1), 'the reason is not cut');
        await why.scrollIntoViewIfNeeded();
        await shot(page, 'rehearse-off', w);
        await page.goto(`${s.url}/#/settings`);
        const card = page.getByTestId('settings-rehearsal');
        const dir = card.getByLabel(/^Rehearsal folder/);
        await dir.fill('not/absolute');
        await dir.blur();
        await card.getByText(/Not saved: .*not an absolute path/).waitFor();
        await card.scrollIntoViewIfNeeded();
        await shot(page, 'settings-rehearsal-dir', w);
        assert.equal(s.db.getSettings().rehearsalDir ?? '', '');
      } finally {
        s.db.sqlite.exec("DELETE FROM rehearsals WHERE stack = 'stack-03'");
        await context.close();
      }
    });

    it('0.2.2: Brief me on an update shows it is reading, then the answer, and Settings has the switch', async () => {
      const { page, context, errors } = await openPage(browser, s, w);
      const chain = s.db.getSettings().providerChain;
      const claude: (typeof chain)[number] = { id: 'claude', provider: 'claude', enabled: true, model: 'm', effort: 'medium', authMode: 'oauth-mount', authPathOrEnv: '', sandboxImage: 'x' };
      s.db.updateSettings({ providerChain: [claude] });
      try {
        await page.goto(s.url);
        await openStack(page, 'stack-03');
        await page.getByTestId('brief-me').click();
        await page.getByRole('button', { name: 'Reading up...', exact: true }).waitFor();
        assert.equal(await page.getByTestId('brief-me').isDisabled(), true);
        const out = { verdict: 'move', why: 'PostgreSQL 17 cannot read files written by 16, so the data has to be moved first.', points: ['Take a dump with 16, then load it into an empty 17.', 'No open bug report is about this move.'] };
        s.briefing.answer(`BRIEFING: ${JSON.stringify(out)}`);
        // The answer reaches the page by itself: no reload here.
        const note = page.getByTestId('briefing');
        await note.getByText('Needs a move first', { exact: true }).waitFor();
        await note.getByText(out.points[0]!).waitFor();
        await page.getByRole('button', { name: 'Ask AI first', exact: true }).waitFor();
        await note.scrollIntoViewIfNeeded();
        assert.deepEqual((await seriousA11y(page)).map((v) => a11yKey('briefing', v)), []);
        assert.equal(await sidewaysOverflow(page), 0);
        await shot(page, 'briefing', w);

        await page.goto(`${s.url}/#/settings`);
        const box = page.getByRole('switch', { name: 'Brief me before big updates' });
        await box.scrollIntoViewIfNeeded();
        await Promise.all([page.waitForResponse((r) => r.url().endsWith('/api/settings') && r.request().method() === 'PATCH'), box.click()]);
        assert.equal(s.db.getSettings().briefBigUpdates, true);
        await page.getByRole('switch', { name: 'Brief me before big updates', checked: true }).waitFor();
        await shot(page, 'briefing-setting', w);
        assert.equal(await sidewaysOverflow(page), 0);
        assert.deepEqual(errors, []);
      } finally {
        s.db.updateSettings({ providerChain: chain, briefBigUpdates: false });
        s.db.updateStack('stack-03', { briefings: [] });
        await context.close();
      }
    });

    it('0.2.2: skip an update with a reason, find it in the Skipped lists, and have it offered again', async () => {
      const { page, context, errors } = await openPage(browser, s, w);
      const pending = s.db.getStack('stack-03')!.pendingUpdate!;
      const reason = 'Nextcloud does not support 17 yet';
      const axe = async (where: string) => assert.deepEqual((await seriousA11y(page)).map((v) => a11yKey(where, v)), []);
      try {
        await page.goto(s.url);
        await openStack(page, 'stack-03');
        await page.getByRole('button', { name: 'Skip this one', exact: true }).click();
        const dialog = page.getByRole('dialog', { name: /^Skip 17 for stack-03/ });
        await dialog.waitFor();
        const go = dialog.getByRole('button', { name: 'Skip this version', exact: true });
        assert.equal(await go.isDisabled(), true, 'a skip needs a reason');
        await dialog.getByLabel('Why are you skipping it?').fill(reason);
        assert.ok(Date.parse(await dialog.getByLabel('Look at it again on').inputValue()) > Date.now() + 150 * 86_400_000, 'about six months ahead');
        await axe('skip-dialog');
        assert.equal(await sidewaysOverflow(page), 0);
        await shot(page, 'skip-dialog', w);
        await go.click();
        await dialog.waitFor({ state: 'detached' });
        const row = page.getByTestId('skipped-update');
        await row.getByText(`Why: ${reason}`).waitFor();
        assert.equal(await page.getByTestId('update-button').count(), 0, 'the update is hidden');
        await row.scrollIntoViewIfNeeded();
        await shot(page, 'skipped-stack', w);

        // Its review day comes, and the Overview says so.
        s.db.updateStack('stack-03', { skippedUpdates: s.db.getStack('stack-03')!.skippedUpdates!.map((k) => ({ ...k, reviewOn: '2020-01-01' })) });
        await page.goto(`${s.url}/#/overview`);
        await page.reload();
        await page.getByRole('button', { name: /^Pending Updates.*1 skipped, 1 to review/ }).click();
        await page.getByTestId('skipped-update').getByText('review due since 2020-01-01').waitFor();
        await axe('skipped-overview');
        assert.equal(await sidewaysOverflow(page), 0);
        await shot(page, 'skipped-overview', w);
        await page.getByRole('button', { name: 'Open stack-03', exact: true }).click();

        await page.getByRole('button', { name: 'Offer again', exact: true }).click();
        await page.getByTestId('skipped-before').getByText(reason).waitFor();
        await openActions(page);
        await page.getByTestId('update-button').waitFor();
        assert.equal(await page.getByTestId('skipped-update').count(), 0);
        await page.getByTestId('skipped-before').scrollIntoViewIfNeeded();
        await shot(page, 'skipped-before', w);

        // Skipped again, for the list and its filter.
        await page.getByRole('button', { name: 'Skip this one', exact: true }).click();
        await dialog.getByLabel('Why are you skipping it?').fill(reason);
        await go.click();
        await page.getByTestId('skipped-update').waitFor();
        await page.goto(`${s.url}/#/stacks`);
        const more = page.getByRole('button', { name: /^Tools & filters/ });
        if (await more.isVisible()) await more.click();
        await page.getByRole('button', { name: 'skipped (1)', exact: true }).click();
        await page.getByText('Skipped: 17').waitFor();
        assert.equal(await page.locator('tbody tr').count(), 1);
        await shot(page, 'skipped-list', w);
      } finally {
        s.db.updateStack('stack-03', { pendingUpdate: pending, skippedUpdates: [] });
        await context.close();
      }
      assert.deepEqual(errors, []);
    });

    it('0.2.2: the page follows an update as it runs, without a refresh, and shows no false alarm', async () => {
      const { page, context, errors } = await openPage(browser, s, w);
      const before = s.db.getStack('stack-03')!;
      const p = before.pendingUpdate!;
      // Docker's next look at the stack: its container as given, every other stack as it was.
      const seen = (ctn: Partial<ContainerRecord>) => {
        const all = s.db.listStacks().flatMap((k) => k.containers.map((c) => (k.name === 'stack-03' ? { ...c, ...ctn } : c)));
        s.db.upsertDiscoveredContainers(all, all.filter((c) => c.composeFile).map((c) => ({ name: c.stackName, composeFile: c.composeFile as string })));
      };
      const { state, health, exitCode } = before.containers[0]!;
      let finish!: () => void;
      const gate = new Promise<void>((r) => (finish = r));
      let running: Promise<void> | undefined;
      try {
        await page.goto(s.url);
        await openStack(page, 'stack-03');
        await page.getByTestId('update-button').waitFor();
        assert.equal(await page.getByTestId('stack-activity').count(), 0);

        // What the updater does: the lock, the record, the step, the container stopped for the backup.
        running = s.locks.withStackLock('stack-03', 'update', () => gate);
        s.db.updateStack('stack-03', {
          failedUpdates: [{ serviceName: p.serviceName, tag: p.newTag, ...(p.digest ? { digest: p.digest } : {}), failedAt: new Date().toISOString(), message: INTERRUPTED }],
        });
        seen({ state: 'exited', health: 'none', exitCode: 137, diagnosis: 'Killed (exit 137)' });
        s.locks.note('stack-03', { step: 'backing up the data', stopped: before.containers.map((c) => c.name) });
        const line = page.getByTestId('stack-activity');
        await line.getByText(`Updating ${p.serviceName} to ${p.newTag}: backing up the data.`).waitFor();
        await page.getByText('stopped for the backup, comes back by itself').first().waitFor();
        assert.equal(await page.getByText('Issue Diagnosis').count(), 0, 'no crash is reported');
        assert.equal(await page.getByText('was interrupted').count(), 0, 'a running update is not an interrupted one');
        assert.equal(await page.getByTestId('update-button').isDisabled(), true);
        assert.equal((await page.getByTestId('update-button').innerText()).trim(), 'Updating...');
        assert.deepEqual((await seriousA11y(page)).map((v) => a11yKey('update-running', v)), []);
        assert.equal(await sidewaysOverflow(page), 0);
        await shot(page, 'update-running', w);

        s.locks.note('stack-03', { step: 'checking that the new version is healthy' });
        await line.getByText('checking that the new version is healthy').waitFor();

        // It ends: the line gives way to how it went, again without a refresh.
        s.db.updateStack('stack-03', { failedUpdates: [] });
        seen({ state, health, exitCode, diagnosis: undefined });
        s.db.addWorkLog({ queueId: null, stackName: 'stack-03', actor: 'quietus', provider: null, outcome: 'updated', summary: 'Updated for the test', details: '' });
        finish();
        await running;
        await page.getByText('Updated for the test').first().waitFor();
        assert.equal(await line.count(), 0);
        await shot(page, 'update-ended', w);
      } finally {
        finish();
        await running;
        s.db.updateStack('stack-03', { pendingUpdate: p, failedUpdates: before.failedUpdates ?? [] });
        seen({ state, health, exitCode, diagnosis: undefined });
        await context.close();
      }
      assert.deepEqual(errors, []);
    });

    it('0.2.2: an update that needs a manual move says so, and Update Now stays', async () => {
      const { page, context, errors } = await openPage(browser, s, w);
      const before = s.db.getStack('stack-03')!;
      const major = before.pendingUpdate!;
      const p = { ...major, newTag: '16.5', semverDiff: 'minor' as const };
      try {
        s.db.updateStack('stack-03', {
          tier: 'agent-only',
          pendingUpdate: p,
          failedUpdates: [{ serviceName: p.serviceName, tag: '16.4', failedAt: new Date().toISOString(), message: 'Health check failed', manualMove: '16.4 needs a manual data export and import.' }],
        });
        await page.goto(s.url);
        await openStack(page, 'stack-03');
        await page.getByText('Needs a manual move', { exact: true }).waitFor();
        assert.match(await page.getByTestId('manual-move').innerText(), /16\.4 needs its data moved by hand first: .16\.4 needs a manual data export and import\../);
        await page.getByTestId('update-now').waitFor();
        assert.deepEqual((await seriousA11y(page)).map((v) => a11yKey('manual-move', v)), []);
        assert.equal(await sidewaysOverflow(page), 0);
        await page.getByTestId('manual-move').scrollIntoViewIfNeeded();
        await shot(page, 'manual-move', w);
      } finally {
        s.db.updateStack('stack-03', { tier: before.tier, pendingUpdate: major, failedUpdates: before.failedUpdates ?? [] });
        await context.close();
      }
      assert.deepEqual(errors, []);
    });

    it('0.2.2: an agent-only stack offers Update Now beside Send to Agent, and asks first', async () => {
      const { page, context, errors } = await openPage(browser, s, w);
      const before = s.db.getStack('stack-03')!;
      const major = before.pendingUpdate!;
      const p = { ...major, newTag: '16.4', semverDiff: 'minor' as const };
      try {
        s.db.updateStack('stack-03', {
          tier: 'agent-only',
          pendingUpdate: p,
          failedUpdates: [{ serviceName: p.serviceName, tag: p.newTag, ...(p.digest ? { digest: p.digest } : {}), failedAt: new Date().toISOString(), message: 'Image pull failed. Nothing was changed.', retryAt: new Date(Date.now() + 3600_000).toISOString(), tries: 1 }],
        });
        await page.goto(s.url);
        await openStack(page, 'stack-03');
        const now = page.getByTestId('update-now');
        await now.waitFor();
        assert.equal((await page.getByTestId('update-button').innerText()).trim(), 'Let the agent do it');
        await page.getByText(`Download of ${p.newTag} failed`).waitFor();
        assert.deepEqual((await seriousA11y(page)).map((v) => a11yKey('update-now', v)), []);
        assert.equal(await sidewaysOverflow(page), 0);
        await now.scrollIntoViewIfNeeded();
        await shot(page, 'update-now', w);
        const sent: Array<{ force?: boolean }> = [];
        await page.route('**/api/stacks/stack-03/update', async (route) => {
          sent.push(route.request().postDataJSON() as { force?: boolean });
          await route.fulfill({ json: { ok: true, message: 'Updated for the test' } });
        });
        await now.click();
        const dialog = page.getByRole('dialog', { name: /^Update .* now\?$/ });
        await dialog.getByText('without the agent').waitFor();
        await shot(page, 'update-now-confirm', w);
        await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
        await dialog.waitFor({ state: 'detached' });
        assert.equal(sent.length, 0);
        await now.click();
        await dialog.getByRole('button', { name: 'Update now', exact: true }).click();
        await page.getByText('Updated for the test').first().waitFor();
        assert.deepEqual(sent.map((b) => b.force), [true]);
        // The seeded update is a database's new major: its data has to move, so only the agent may look at it.
        s.db.updateStack('stack-03', { pendingUpdate: major, failedUpdates: [] });
        await page.goto(s.url);
        await openStack(page, 'stack-03');
        await page.getByTestId('update-button').waitFor();
        assert.equal(await page.getByTestId('update-now').count(), 0);
      } finally {
        s.db.updateStack('stack-03', { tier: before.tier, pendingUpdate: major, failedUpdates: before.failedUpdates ?? [] });
        await context.close();
      }
      assert.deepEqual(errors, []);
    });

    it('0.2.2: a floating tag offers the switch to its version tag, and says why when there is none', async () => {
      const { page, context, errors } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await openStack(page, 'stack-03');
        let answer: object = { reason: 'No version tag in the registry holds exactly the image that runs now.' };
        const sent: Array<{ tag?: string }> = [];
        await page.route('**/api/stacks/stack-03/version-tag*', async (route) => {
          if (route.request().method() === 'GET') return route.fulfill({ json: answer });
          sent.push(route.request().postDataJSON() as { tag?: string });
          return route.fulfill({ json: { ok: true, message: 'Switched for the test' } });
        });
        const button = page.getByTestId('switch-version-tag').first();
        await button.click();
        await page.getByText('No version tag in the registry').first().waitFor();
        answer = { tag: '16.4' };
        await button.click();
        const dialog = page.getByRole('alertdialog').or(page.getByRole('dialog')).filter({ hasText: 'the app itself does not change' }).last();
        await dialog.waitFor();
        assert.equal(sent.length, 0);
        await shot(page, 'version-tag-confirm', w);
        await dialog.getByRole('button', { name: 'Switch to 16.4', exact: true }).click();
        await page.getByText('Switched for the test').first().waitFor();
        assert.deepEqual(sent.map((x) => x.tag), ['16.4']);
        await button.scrollIntoViewIfNeeded();
        assert.deepEqual((await seriousA11y(page)).map((v) => a11yKey('version-tag', v)), []);
        assert.equal(await sidewaysOverflow(page), 0);
        await shot(page, 'version-tag', w);
      } finally {
        await context.close();
      }
      assert.deepEqual(errors, []);
    });

    it('U02: watch-only shows its banner and the startup check, asks before acting, and Settings turns it on again', async () => {
      const { page, context, errors } = await openPage(browser, s, w);
      s.db.updateSettings({ watchOnly: true });
      try {
        await page.goto(s.url);
        const banner = page.getByTestId('watch-only-banner');
        await banner.waitFor();
        await banner.locator('[data-check="docker"][data-ok="true"]').waitFor();
        assert.equal(await banner.locator('[data-check]').count(), 4);
        // The seeded Docker has no images: the missing one is named with its command. (Backups may be flagged too: a test /tmp can be under 1 GB.)
        assert.match((await banner.locator('[data-check="agent-image"][data-ok="false"]').innerText()).trim(), /docker pull ghcr\.io\/judgebreddd\/quietus-agent/);
        assert.equal(await sidewaysOverflow(page), 0);
        await shot(page, 'watch-only', w);
        await banner.getByRole('button', { name: 'Let Quietus act' }).click();
        await page.getByRole('button', { name: 'Cancel', exact: true }).click();
        assert.equal(s.db.getSettings().watchOnly, true, 'Cancel changes nothing');
        await banner.getByRole('button', { name: 'Let Quietus act' }).click();
        await page.getByRole('button', { name: 'Let it act', exact: true }).click();
        await banner.waitFor({ state: 'detached' });
        assert.equal(s.db.getSettings().watchOnly, false);
        await page.getByRole('button', { name: 'Settings', exact: true }).click();
        await page.getByTestId('settings-watch-only').getByRole('switch', { name: 'Watch-only' }).click();
        await page.getByTestId('settings-watch-only').getByText('Saved', { exact: true }).waitFor();
        assert.equal(s.db.getSettings().watchOnly, true);
      } finally {
        s.db.updateSettings({ watchOnly: false });
        await context.close();
      }
      assert.deepEqual(errors, []);
    });

    it('a lazy chunk that is gone after an upgrade reloads the page instead of leaving a blank tab (P2-1)', async () => {
      const { page, context } = await openPage(browser, s, w);
      let editorRequests = 0;
      let documents = 0;
      // The first request for the editor chunk fails (the build it belonged to was replaced); the reload gets the new one.
      await page.route(/\/assets\/code-editor-[^/]*\.js$/, (route) => (editorRequests++ === 0 ? route.abort() : route.continue()));
      page.on('request', (r) => {
        if (r.isNavigationRequest() && new URL(r.url()).pathname === '/') documents++;
      });
      try {
        await page.goto(s.url);
        await page.getByRole('button', { name: 'Stacks', exact: true }).waitFor();
        await openStack(page, 'stack-18');
        await Promise.all([page.waitForEvent('load'), page.getByRole('button', { name: /^Settings files \(\d+\)/ }).click()]);
        // T11: the reload comes back to #/stacks/stack-18/files, which asks for the editor chunk again by itself. Wait for
        // the editor, the last thing on that page: anything earlier races with the second request.
        await page.locator('.cm-content').first().waitFor();
        assert.equal(documents, 2, 'the page was loaded again once');
        assert.equal(editorRequests, 2, 'the editor chunk: refused before the reload, served after it');
        assert.ok((await page.locator('#root').innerHTML()).length > 100, 'the app is on screen, not blank');
      } finally {
        await context.close();
      }
    });

    it('a chunk that stays gone reloads once, then fails with the real import error (P2-A)', async () => {
      const { page, context, errors } = await openPage(browser, s, w);
      let documents = 0;
      await page.route(/\/assets\/code-editor-[^/]*\.js$/, (route) => route.abort());
      page.on('request', (r) => {
        if (r.isNavigationRequest() && new URL(r.url()).pathname === '/') documents++;
      });
      try {
        await page.goto(s.url);
        await page.getByRole('button', { name: 'Stacks', exact: true }).waitFor();
        await openStack(page, 'stack-18');
        await Promise.all([page.waitForEvent('load'), page.getByRole('button', { name: /^Settings files \(\d+\)/ }).click()]);
        // p17 X08: the reload comes back to #/stacks/stack-18/files, so the editor asks for its chunk again by itself
        for (let i = 0; i < 50 && !errors.some((e) => e.includes('Failed to fetch dynamically imported module')); i++) await page.waitForTimeout(100);
        assert.equal(documents, 2, 'no second reload within a minute');
        assert.ok(
          errors.some((e) => e.includes('Failed to fetch dynamically imported module')),
          `the import error reaches the page, not a TypeError: ${JSON.stringify(errors)}`,
        );
      } finally {
        await context.close();
      }
    });

    it('the seed is what the screens show: 36 stacks, one escalated item, one pending update, one backup', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await page.getByRole('button', { name: 'Queue & Work Log', exact: true }).click();
        // p17 X12: the escalated job is on the page itself (Retry and Dismiss), not behind "Show history"
        await page.getByTestId('escalated-item').getByText('stack-04 keeps failing its health check').first().waitFor();
        assert.equal(s.db.listStacks().length, 36);
        assert.equal(s.db.listBackups().length, 1);
        assert.equal(s.db.listStacks().filter((x) => x.pendingUpdate).length, 1);
        assert.equal(s.db.listQueue().filter((q) => q.status === 'escalated').length, 1);
      } finally {
        await context.close();
      }
    });
  });
}

// ---- X06: phone and tablet layout ----
const VIEW_NAMES = ['Overview', 'Stacks', 'Queue & Work Log', 'Agents & API', 'Settings', 'Docs'];

/** Elements whose right or left edge is outside the window and that no scroller that fits the window clips. */
async function wideElements(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const out: string[] = [];
    for (const el of Array.from(document.body.querySelectorAll('*'))) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (r.right <= vw + 1 && r.left >= -1) continue;
      let clipped = false;
      for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
        if (getComputedStyle(a).overflowX !== 'visible') {
          const ar = a.getBoundingClientRect();
          clipped = ar.right <= vw + 1 && ar.left >= -1;
          break;
        }
      }
      if (!clipped) out.push(`${el.tagName.toLowerCase()}${el.className && typeof el.className === 'string' ? '.' + el.className.split(' ')[0] : ''} ${Math.round(r.left)}..${Math.round(r.right)} of ${vw}`);
    }
    return out.slice(0, 8);
  });
}

/** Visible, enabled controls smaller than 44 px either way (switches and checkboxes have their own 44 px hit area). */
async function smallControls(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const out: string[] = [];
    // p17 (a): links too, and a checkbox or radio is measured by its label row (the thing a thumb hits)
    const sel = 'button, select, input:not([type=hidden]), [role=button], [role=tab], a[href]';
    for (const el of Array.from(document.querySelectorAll<HTMLElement>(sel))) {
      if ((el as HTMLButtonElement).disabled || el.closest('.cm-editor') || el.closest('.sr-only') || el.getAttribute('role') === 'switch') continue;
      if (el instanceof HTMLAnchorElement && el.parentElement?.closest('p, li, td, dd, span, label')) continue; // a link in a sentence keeps its line (index.css)
      const isBox = el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio');
      const r = (isBox ? (el.closest('label') ?? el) : el).getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (r.height < 43.5 || r.width < 43.5) out.push(`${el.tagName.toLowerCase()} "${(el.getAttribute('aria-label') || el.innerText || el.getAttribute('title') || '').trim().slice(0, 24)}" ${Math.round(r.width)}x${Math.round(r.height)}`);
    }
    return out.slice(0, 10);
  });
}

for (const w of SMALL_WIDTHS) {
  describe(`X06: phone and tablet at ${w.width}px`, () => {
    let s: Seeded;
    before(async () => {
      s = await startServer();
      s.db.updateStack('stack-16', { tags: ['webapp'] });
    });
    after(async () => {
      await s?.close();
    });

    it('phone: the first stack is on the first screen, the tools and filters fold behind one button, and a filter left on is counted', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await page.getByRole('button', { name: 'Stacks', exact: true }).click();
        const fold = page.getByRole('button', { name: /^Tools & filters/ });
        const bulk = page.getByRole('button', { name: 'Bulk Policy' });
        const pinned = page.getByRole('button', { name: 'pinned', exact: true });
        await page.getByRole('button', { name: 'New Stack' }).waitFor();
        if (w.width >= 640) {
          assert.equal(await fold.isVisible(), false, 'no fold on a wider screen');
          assert.ok((await bulk.isVisible()) && (await pinned.isVisible()));
          return;
        }
        assert.equal(await fold.getAttribute('aria-expanded'), 'false');
        assert.equal(await bulk.isVisible(), false);
        assert.equal(await pinned.isVisible(), false);
        const row = await page.getByTitle('loose-1', { exact: true }).first().boundingBox();
        assert.ok(row && row.y + row.height < w.height, `the first stack is at ${row?.y}px of ${w.height}`);
        await shot(page, 'phone-stacks-folded', w);
        await fold.click();
        assert.ok(await bulk.isVisible());
        await pinned.click();
        await shot(page, 'phone-stacks-open', w);
        await fold.click();
        assert.equal(await pinned.isVisible(), false);
        assert.match(await fold.innerText(), /\(1 on\)/, 'a hidden filter is still named');
      } finally {
        await context.close();
      }
    });

    it('phone: every menu button shows its name, on one row, and the page names its icon and manifest', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        const nav = page.getByRole('navigation', { name: 'Main' });
        await nav.waitFor();
        const names = ['Overview', 'Stacks', 'Queue', 'Agents', 'Settings', 'Docs'];
        const tops = new Set<number>();
        for (const n of names) {
          const label = nav.getByText(n, { exact: true }).locator('visible=true');
          assert.equal(await label.count(), 1, n);
          tops.add(Math.round((await label.boundingBox())!.y));
        }
        assert.equal(tops.size, 1, `one row: ${[...tops]}`);
        const files = await page.evaluate(async () => {
          const manifest = document.querySelector<HTMLLinkElement>('link[rel=manifest]')!.href;
          const m = (await (await fetch(manifest)).json()) as { display: string; start_url: string; icons: Array<{ src: string; sizes: string }> };
          const sizes = [];
          for (const src of [...m.icons.map((i) => i.src), document.querySelector<HTMLLinkElement>('link[rel=apple-touch-icon]')!.href]) {
            const img = new Image();
            img.src = src;
            await img.decode();
            sizes.push(img.naturalWidth);
          }
          return { display: m.display, start: m.start_url, sizes, bar: document.querySelector<HTMLMetaElement>('meta[name=theme-color]')!.content, body: getComputedStyle(document.body).backgroundColor };
        });
        assert.deepEqual([files.display, files.start, files.sizes], ['standalone', '/', [192, 512, 512, 180]]);
        assert.equal(files.bar, files.body, 'the status bar takes the page colour');
        await shot(page, 'phone-nav', w);
      } finally {
        await context.close();
      }
    });

    it('X06: no element is wider than the screen on any view, and the nav is a top bar', async () => {
      const { page, context, errors } = await openPage(browser, s, w);
      const problems: string[] = [];
      try {
        await page.goto(s.url);
        await page.getByRole('button', { name: 'Stacks', exact: true }).waitFor();
        for (const view of VIEW_NAMES) {
          await page.getByRole('button', { name: view, exact: true }).click();
          await page.waitForTimeout(500);
          const docs = await page.getByRole('button', { name: 'Docs', exact: true }).boundingBox();
          if (!docs || docs.y > 130) problems.push(`${view}: the nav is not a top bar (Docs at y ${docs?.y})`);
          for (const e of await wideElements(page)) problems.push(`${view}: ${e}`);
          const over = await sidewaysOverflow(page);
          if (over > 0) problems.push(`${view}: ${over}px of sideways scroll`);
          if (view === 'Stacks') await shot(page, 'x06-stacks', w);
          if (view === 'Overview') await shot(page, 'x06-overview', w);
        }
      } finally {
        await context.close();
      }
      assert.deepEqual(problems, []);
      assert.deepEqual(errors, []);
    });

    it('X06: a stack opens full screen with a Back button, and nothing in it is wider than the screen', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await openStack(page, 'stack-16');
        const sheet = page.getByRole('dialog', { name: 'stack-16', exact: true });
        const box = await sheet.boundingBox();
        assert.ok(box && box.x <= 1 && box.width >= w.width - 1, `the sheet fills the screen: ${JSON.stringify(box)}`);
        await page.waitForTimeout(400);
        assert.deepEqual(await wideElements(page), []);
        await shot(page, 'x06-stack-detail', w);
        await sheet.getByRole('button', { name: /^Back to stacks/ }).click();
        await sheet.waitFor({ state: 'detached' });
      } finally {
        await context.close();
      }
    });

    it('DUWOP: an info tip opens on hover, reads as a tooltip and closes on Escape', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await goTo(page, 'Queue & Work Log');
        await page.getByRole('button', { name: 'More info' }).first().hover();
        const shown = page.getByRole('tooltip').filter({ hasText: 'Service-owned sequential queue' });
        await shown.waitFor({ timeout: 4000 });
        await shot(page, 'duwop-tooltip', w);
        await page.keyboard.press('Escape');
        await shown.waitFor({ state: 'hidden', timeout: 4000 });
      } finally {
        await context.close();
      }
    });

    it('DUWOP: a dialog keeps its own width (max-w-2xl by default, the caller\'s max-w-md when given)', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await goTo(page, 'Stacks');
        await page.getByRole('button', { name: 'New Stack' }).click();
        const box = await page.getByRole('dialog', { name: /Create New Compose Stack/ }).boundingBox();
        assert.ok(box && box.width <= Math.min(672, w.width * 0.92) + 1, `New Stack dialog is ${box?.width}px wide at ${w.width}`);
        if (w.width >= 768) assert.ok(box && box.width > 448, `New Stack dialog shrank to ${box?.width}px`);
      } finally {
        await context.close();
      }
    });

    it('X06: touch controls are at least 44 px on every view and in a stack', async () => {
      const { page, context } = await openPage(browser, s, w);
      const small: string[] = [];
      try {
        await page.goto(s.url);
        await page.getByRole('button', { name: 'Stacks', exact: true }).waitFor();
        for (const view of VIEW_NAMES) {
          await page.getByRole('button', { name: view, exact: true }).click();
          await page.waitForTimeout(400);
          for (const c of await smallControls(page)) small.push(`${view}: ${c}`);
        }
        await openStack(page, 'stack-16');
        await page.waitForTimeout(400);
        for (const c of await smallControls(page)) small.push(`stack detail: ${c}`);
        // p17 (a): the other stack tabs, and the dialogs (at 390 and 768)
        for (const tab of [/^Settings files/, /^Images \(\d+\) & Logs/]) {
          await page.getByRole('button', { name: tab }).click();
          await page.waitForTimeout(300);
          for (const c of await smallControls(page)) small.push(`stack tab ${tab}: ${c}`);
        }
        await page.getByRole('button', { name: 'Delete app...' }).click();
        await page.getByRole('dialog', { name: /^Delete / }).waitFor();
        for (const c of await smallControls(page)) small.push(`purge dialog: ${c}`);
        await page.keyboard.press('Escape');
        await page.getByRole('dialog', { name: /^Delete / }).waitFor({ state: 'detached' });
        await page.keyboard.press('Escape');
        await page.getByRole('dialog').waitFor({ state: 'detached' });
        for (const [open, title] of [
          ['New Stack', /Create New Compose Stack/],
          ['Host Images', /Host Docker Images/],
          ['Orphan Volumes', /Orphan Volumes \(2\)/],
          ['Label Macros', /Compose Label Macros/],
          ['Bulk Policy', /Bulk Stack Policy/],
        ] as const) {
          if (open !== 'New Stack') await openTools(page);
          await page.getByRole('button', { name: open }).click();
          await page.getByRole('dialog', { name: title }).waitFor();
          await page.waitForTimeout(300);
          for (const c of await smallControls(page)) small.push(`${open} dialog: ${c}`);
          await page.keyboard.press('Escape');
          await page.getByRole('dialog').waitFor({ state: 'detached' });
        }
      } finally {
        await context.close();
      }
      assert.deepEqual(small, []);
    });

    it('X06: a long image name breaks, and the stack list shows image and tags without the wide columns', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await page.getByRole('button', { name: 'Stacks', exact: true }).click();
        await page.getByPlaceholder('Filter stacks by name...').fill('stack-34');
        const image = page.getByText(LONG_IMAGE).locator('visible=true').first();
        await image.waitFor({ timeout: 4000 });
        assert.deepEqual(await wideElements(page), []);
        assert.equal(await sidewaysOverflow(page), 0);
        const b = await image.boundingBox();
        assert.ok(b && b.x + b.width <= w.width + 1, 'the image name stays inside the screen');
        await page.getByPlaceholder('Filter stacks by name...').fill('stack-16');
        await page.getByText('#webapp', { exact: true }).locator('visible=true').first().waitFor({ timeout: 4000 });
      } finally {
        await context.close();
      }
    });

    it('X06: the detail header does not repeat the stack name and keeps the compose path', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await openStack(page, 'stack-16');
        const sheet = page.getByRole('dialog', { name: 'stack-16', exact: true });
        assert.equal(await sheet.locator('[data-slot=card-title]').filter({ hasText: /^stack-16$/ }).count(), 0);
        assert.match(await sheet.locator('[data-slot=card-description]').first().innerText(), /docker-compose\.yml/);
      } finally {
        await context.close();
      }
    });
  });
}

// ---- X07 (keyboard and screen reader) and X09 (status colours as tokens) ----
for (const w of WIDTHS) {
  describe(`X07 and X09 at ${w.width}px`, () => {
    let s: Seeded;
    before(async () => {
      s = await startServer({
        docker: {
          composeRestart: async () => {
            throw new Error(RESTART_ERROR);
          },
        },
      });
    });
    after(async () => {
      await s?.close();
    });

    /** Tab until the focused element satisfies `want` (at most `max` presses). */
    async function tabTo(page: Page, want: () => boolean, max = 150): Promise<void> {
      for (let i = 0; i < max; i++) {
        await page.keyboard.press('Tab');
        if (await page.evaluate(want)) return;
      }
      throw new Error('Tab never reached the control');
    }

    it('X07: with the keyboard alone, open a stack and press Restart', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await page.getByRole('button', { name: 'Stacks', exact: true }).click();
        await page.getByPlaceholder('Filter stacks by name...').focus();
        await page.keyboard.type('stack-16');
        await tabTo(page, () => (document.activeElement as HTMLElement | null)?.getAttribute('title') === 'stack-16');
        await page.keyboard.press('Enter');
        await page.getByRole('dialog', { name: 'stack-16', exact: true }).waitFor();
        await tabTo(page, () => (document.activeElement as HTMLElement | null)?.innerText?.trim() === 'More actions');
        await page.keyboard.press('Enter');
        await tabTo(page, () => (document.activeElement as HTMLElement | null)?.innerText?.trim() === 'Restart');
        await page.keyboard.press('Enter');
        await page.getByText(RESTART_ERROR).first().waitFor({ timeout: 6000 });
      } finally {
        await context.close();
      }
    });

    it('X07: the four Overview cards are buttons that open with Enter', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await page.getByRole('button', { name: 'Overview', exact: true }).click();
        const card = page.getByRole('button', { name: /^Pending Updates/ }).first();
        await card.focus();
        await page.keyboard.press('Enter');
        await page.getByRole('dialog', { name: /Pending Updates/ }).waitFor({ timeout: 4000 });
        await page.keyboard.press('Escape');
        await page.getByRole('dialog').waitFor({ state: 'detached' });
        await page.waitForFunction(() => /Pending Updates/.test((document.activeElement as HTMLElement | null)?.innerText ?? ''), null, { timeout: 3000 });
      } finally {
        await context.close();
      }
    });

    it('X07: the current view, filter and tab are marked, and the headings are in order', async () => {
      const { page, context } = await openPage(browser, s, w);
      const problems: string[] = [];
      try {
        await page.goto(s.url);
        await page.getByRole('button', { name: 'Stacks', exact: true }).waitFor();
        for (const view of VIEW_NAMES) {
          await page.getByRole('button', { name: view, exact: true }).click();
          await page.waitForTimeout(300);
          const current = await page.locator('aside button[aria-current="page"]').allInnerTexts();
          if (current.length !== 1 || !current[0]?.includes(view.split(' ')[0] ?? view)) problems.push(`${view}: aria-current on ${JSON.stringify(current)}`);
          const levels = await page.evaluate(() => Array.from(document.querySelectorAll('h1,h2,h3,h4,h5,h6')).filter((h) => (h as HTMLElement).getBoundingClientRect().height > 0).map((h) => Number(h.tagName[1])));
          if (levels[0] !== 1) problems.push(`${view}: starts at h${levels[0]}`);
          levels.forEach((l, i) => {
            if (i > 0 && l > (levels[i - 1] ?? 0) + 1) problems.push(`${view}: h${levels[i - 1]} then h${l}`);
          });
        }
        await page.getByRole('button', { name: 'Stacks', exact: true }).click();
        await openTools(page);
        assert.equal(await page.getByRole('button', { name: 'all', exact: true, pressed: true }).count(), 1, 'the tier filter all is pressed');
        await openTools(page);
        await page.getByRole('button', { name: 'auto-all', exact: true }).first().click();
        assert.equal(await page.getByRole('button', { name: 'auto-all', exact: true, pressed: true }).count(), 1, 'the chosen tier filter is pressed');
        assert.equal(await page.getByRole('button', { name: 'all', exact: true, pressed: false }).count(), 1, 'all is no longer pressed');
        await page.getByRole('button', { name: 'all', exact: true }).first().click();
        await openStack(page, 'stack-16');
        await page.getByRole('button', { name: /^Settings files \(\d+\)/ }).click();
        assert.equal(await page.getByRole('button', { name: /^Settings files \(\d+\)/ }).getAttribute('aria-current'), 'true');
        assert.notEqual(await page.getByRole('button', { name: /^Images \(\d+\) & Logs/ }).getAttribute('aria-current'), 'true');
        const levels = await page.evaluate(() => Array.from(document.querySelectorAll('[role=dialog] h1,[role=dialog] h2,[role=dialog] h3,[role=dialog] h4')).map((h) => Number(h.tagName[1])));
        levels.forEach((l, i) => {
          if (i > 0 && l > (levels[i - 1] ?? 0) + 1) problems.push(`stack detail: h${levels[i - 1]} then h${l}`);
        });
      } finally {
        await context.close();
      }
      assert.deepEqual(problems, []);
    });

    it('X07: focus goes back to what opened a dialog, and a result is announced', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await page.getByRole('button', { name: 'Stacks', exact: true }).click();
        await page.getByRole('button', { name: 'New Stack' }).focus();
        await page.keyboard.press('Enter');
        await page.getByRole('dialog', { name: /Create New Compose Stack/ }).waitFor();
        await page.keyboard.press('Escape');
        await page.getByRole('dialog').waitFor({ state: 'detached' });
        // Radix gives focus back a tick after the dialog unmounts, so wait for it rather than read once.
        await page.waitForFunction(() => (document.activeElement as HTMLElement | null)?.innerText?.trim() === 'New Stack', null, { timeout: 3000 });
        await page.getByPlaceholder('Filter stacks by name...').fill('stack-16');
        const row = page.getByTitle('stack-16', { exact: true }).first();
        await row.focus();
        await page.keyboard.press('Enter');
        await page.getByRole('dialog', { name: 'stack-16', exact: true }).waitFor();
        await page.keyboard.press('Escape');
        await page.getByRole('dialog').waitFor({ state: 'detached' });
        await page.waitForFunction(() => (document.activeElement as HTMLElement | null)?.getAttribute('title') === 'stack-16', null, { timeout: 3000 });
        await page.getByPlaceholder('Filter stacks by name...').fill('');
        await openTools(page);
        await page.getByRole('button', { name: 'Sync Docker Now' }).click();
        await page.getByRole('status').filter({ hasText: 'Synced with Docker' }).waitFor({ timeout: 6000 });
      } finally {
        await context.close();
      }
    });

    it('X07: Escape then Tab leaves the code editor without closing the dialog', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await page.getByRole('button', { name: 'Stacks', exact: true }).click();
        await page.getByRole('button', { name: 'New Stack' }).click();
        const dialog = page.getByRole('dialog', { name: /Create New Compose Stack/ });
        await dialog.waitFor();
        await dialog.locator('.cm-content').click();
        await page.keyboard.press('Escape');
        await page.waitForTimeout(200);
        assert.equal(await dialog.count(), 1, 'the first Escape in the editor does not close the dialog');
        await page.keyboard.press('Tab');
        const where = await page.evaluate(() => ({ inEditor: Boolean(document.activeElement?.closest('.cm-editor')), inDialog: Boolean(document.activeElement?.closest('[role=dialog]')), at: `${document.activeElement?.tagName}.${String(document.activeElement?.className).slice(0, 40)}`, released: document.querySelector('.cm-content')?.getAttribute('data-escape-released') ?? null }));
        assert.deepEqual({ inEditor: where.inEditor, inDialog: where.inDialog }, { inEditor: false, inDialog: true }, `Tab went to the next control (${JSON.stringify(where)})`);
        await page.keyboard.press('Escape');
        await dialog.waitFor({ state: 'detached' });
      } finally {
        await context.close();
      }
    });

    // ---- X09 ----
    it('X09: ok, warn, danger and info exist as tokens with a light and a dark value', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await page.getByRole('button', { name: 'Stacks', exact: true }).waitFor();
        const read = async (theme: string) =>
          page.evaluate((t) => {
            document.documentElement.setAttribute('data-theme', t);
            document.documentElement.classList.toggle('dark', t !== 'daylight');
            const probe = document.createElement('span');
            document.body.appendChild(probe);
            const out: Record<string, string> = {};
            for (const n of ['ok', 'warn', 'danger', 'info']) {
              probe.style.color = `var(--${n})`;
              out[n] = getComputedStyle(probe).color;
              if (!getComputedStyle(document.documentElement).getPropertyValue(`--${n}`).trim()) out[n] = '';
            }
            probe.remove();
            return out;
          }, theme);
        const dark = await read('obsidian');
        const light = await read('daylight');
        for (const n of ['ok', 'warn', 'danger', 'info']) {
          assert.ok(dark[n], `--${n} has a dark value`);
          assert.ok(light[n], `--${n} has a light value`);
          assert.notEqual(dark[n], light[n], `--${n} differs between dark and light`);
        }
      } finally {
        await context.close();
      }
    });

    it('0.3.1: the list says of each waiting update whether it is major, installs by itself or is your choice', async () => {
      const own = await startServer();
      const { page, context, errors } = await openPage(browser, own, w);
      try {
        own.db.updateSettings({ watchOnly: false });
        const up = (name: string, currentTag: string, newTag: string, semverDiff: PendingUpdate['semverDiff'], serviceName = name): PendingUpdate =>
          ({ serviceName, containerName: name, currentTag, newTag, semverDiff, watcher: 'wud', detectedAt: new Date().toISOString() });
        const wants: Array<[string, Partial<StackRecord>, string]> = [
          ['stack-04', { tier: 'auto-minor', tags: ['protected', 'window:02-05'], pendingUpdates: [up('stack-04', '1.36', '1.37', 'minor')] }, 'Installs by itself|1.37|In its window, 02-05'],
          ['stack-06', { tier: 'auto-minor', tags: ['protected', 'window:02-05'], pendingUpdates: [up('stack-06', '1.36', '2.0', 'major')] }, 'Major|2.0'],
          ['stack-08', { tier: 'auto-minor', pendingUpdates: [up('stack-08', 'latest', 'latest', 'unknown')] }, 'Your choice|New build of latest'],
          ['stack-10', { tier: 'auto-minor', tags: ['protected'], pendingUpdates: [up('stack-10', '1.36', '1.36.1', 'patch'), up('stack-10', '4.1', '5.0', 'major', 'web'), up('stack-10', 'latest', 'latest', 'unknown', 'cache')] }, 'Major|5.0 +2 more'],
          ['stack-12', { tier: 'auto-all', pendingUpdates: [up('stack-12', '1.36', '2.0', 'major')] }, 'Major|2.0|By itself at the next check'],
          ['stack-14', { tier: 'unassigned', pendingUpdates: [up('stack-14', '1.36', '1.37', 'minor')] }, 'Your choice|1.37'],
        ];
        for (const [name, patch] of wants) own.db.updateStack(name, patch);
        await page.goto(own.url);
        await page.getByRole('button', { name: 'Stacks', exact: true }).waitFor();
        await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; animation: none !important; }' });
        await page.evaluate('globalThis.__name = (f) => f'); // the test runner's transpiler wraps named helpers in __name
        for (const theme of ['sisyphus', 'daylight']) {
          await page.getByRole('button', { name: 'Stacks', exact: true }).click();
          await page.evaluate((t) => {
            document.documentElement.setAttribute('data-theme', t);
            document.documentElement.classList.toggle('dark', t !== 'daylight');
          }, theme);
          await openTools(page);
          await page.getByRole('button', { name: /^updates \(/ }).click();
          for (const [name, , want] of wants) {
            const text = await page.getByRole('row').filter({ has: page.getByTitle(name, { exact: true }) }).getByTestId('update-mark').innerText();
            assert.equal(text.replace(/\s*\n\s*/g, '|'), want, `${theme}: ${name}`);
          }
          assert.deepEqual(await page.evaluate(contrastFailures), [], theme);
          assert.deepEqual(await wideElements(page), [], theme);
          assert.equal(await sidewaysOverflow(page), 0, theme);
          await page.getByTestId('update-mark').last().scrollIntoViewIfNeeded();
          await shot(page, `update-marks-${theme}`, w);
          await page.getByRole('button', { name: /^updates \(/ }).click();
          await page.getByRole('button', { name: 'Overview', exact: true }).click();
          await page.getByRole('button', { name: /^Pending Updates/ }).first().click();
          const box = page.getByRole('dialog', { name: /Pending Updates/ });
          await box.waitFor();
          assert.equal(await box.getByText('Installs by itself', { exact: true }).count(), 2, 'every waiting update, not one per app');
          await shot(page, `update-marks-home-${theme}`, w);
          await page.keyboard.press('Escape');
          await box.waitFor({ state: 'detached' });
        }
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
        await own.close();
      }
    });

    it('X09: in each of the five themes every badge and button label has contrast of at least 4.5, and axe finds no contrast problem', async () => {
      s.db.addWorkLog({ queueId: null, stackName: 'stack-04', actor: 'quietus', provider: null, outcome: 'error', summary: 'Contrast row', details: null });
      const { page, context } = await openPage(browser, s, w);
      const bad: string[] = [];
      try {
        await page.goto(s.url);
        await page.getByRole('button', { name: 'Stacks', exact: true }).waitFor();
        await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; animation: none !important; }' });
        await page.evaluate('globalThis.__name = (f) => f'); // the test runner's transpiler wraps named helpers in __name
        for (const theme of ['sisyphus', 'obsidian', 'duskwood', 'midnight', 'forest', 'daylight']) {
          await page.evaluate((t) => {
            document.documentElement.setAttribute('data-theme', t);
            document.documentElement.classList.toggle('dark', t !== 'daylight');
          }, theme);
          for (const view of ['Overview', 'Stacks', 'Queue & Work Log', 'Agents & API', 'Settings']) {
            await page.getByRole('button', { name: view, exact: true }).click();
            await page.waitForTimeout(350);
            if (view === 'Stacks') await openStack(page, 'stack-16');
            for (const f of await page.evaluate(contrastFailures)) bad.push(`${theme}/${view}: ${f}`);
            if (view === 'Stacks') {
              if (w.width === 1440 && theme === 'daylight') await shot(page, 'x09-daylight-stack', w);
              await page.keyboard.press('Escape');
              await page.getByRole('dialog').waitFor({ state: 'detached' });
              if (w.width === 1440 && theme === 'daylight') await shot(page, 'x09-daylight-stacks-list', w);
              // A filled button under the mouse keeps its contrast too (light theme was 3.66).
              await page.getByRole('button', { name: 'New Stack' }).hover();
              for (const f of await page.evaluate(contrastFailures)) bad.push(`${theme}/${view} hover: ${f}`);
            }
            const contrast = (await seriousA11y(page)).filter((v) => v.id === 'color-contrast');
            for (const v of contrast) bad.push(`${theme}/${view}: axe ${a11yKey('', v)} ${v.targets.join(' | ')}`);
          }
        }
      } finally {
        await context.close();
      }
      assert.deepEqual(bad, []);
    });

    it('X09: the charts have a legend and the code editor reads the theme tokens', async () => {
      // The interventions chart only draws when there is something to count.
      for (const outcome of ['updated', 'fixed', 'escalated'] as const) s.db.addWorkLog({ queueId: null, stackName: 'stack-04', actor: 'quietus', provider: null, outcome, summary: `chart ${outcome}`, details: null });
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await page.getByRole('button', { name: 'Overview', exact: true }).click();
        await page.locator('.recharts-legend-wrapper').first().waitFor({ state: 'attached', timeout: 15000 });
        await page.waitForTimeout(500);
        const legend = (await page.locator('.recharts-legend-wrapper').allTextContents()).join(' ');
        for (const label of ['Auto updates', 'Agent fixes', 'Escalations']) assert.match(legend, new RegExp(label));
        await page.getByRole('button', { name: 'Stacks', exact: true }).click();
        await page.getByRole('button', { name: 'New Stack' }).click();
        const editor = page.getByRole('dialog', { name: /Create New Compose Stack/ }).locator('.cm-editor');
        await editor.waitFor();
        const bg = (theme: string) =>
          page.evaluate((t) => {
            document.documentElement.setAttribute('data-theme', t);
            document.documentElement.classList.toggle('dark', t !== 'daylight');
            const probe = document.createElement('span');
            probe.style.backgroundColor = 'var(--muted)';
            document.body.appendChild(probe);
            const want = getComputedStyle(probe).backgroundColor;
            probe.remove();
            return { want, got: getComputedStyle(document.querySelector('.cm-editor') as Element).backgroundColor };
          }, theme);
        for (const theme of ['obsidian', 'daylight']) {
          const r = await bg(theme);
          assert.equal(r.got, r.want, `${theme}: the editor background is --muted`);
        }
      } finally {
        await context.close();
      }
    });
  });
}

/** Runs in the page: badges and enabled buttons whose text colour is under 4.5:1 against what is behind it. */
function contrastFailures(): string[] {
  const cv = document.createElement('canvas');
  cv.width = cv.height = 1;
  const ctx = cv.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D;
  type RGBA = [number, number, number, number];
  const parse = (c: string): RGBA => {
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = '#010203';
    ctx.fillStyle = c;
    ctx.fillRect(0, 0, 1, 1);
    const d = ctx.getImageData(0, 0, 1, 1).data;
    return [d[0] ?? 0, d[1] ?? 0, d[2] ?? 0, (d[3] ?? 0) / 255];
  };
  const over = (top: RGBA, under: RGBA): RGBA => {
    const a = top[3] + under[3] * (1 - top[3]);
    if (a === 0) return [0, 0, 0, 0];
    return [0, 1, 2].map((i) => ((top[i] ?? 0) * top[3] + (under[i] ?? 0) * under[3] * (1 - top[3])) / a).concat(a) as RGBA;
  };
  const backdrop = (el: Element): RGBA => {
    const layers: RGBA[] = [];
    for (let e: Element | null = el; e; e = e.parentElement) {
      const c = parse(getComputedStyle(e).backgroundColor);
      if (c[3] > 0) layers.push(c);
      if (c[3] >= 0.99) break;
    }
    let acc: RGBA = parse(getComputedStyle(document.documentElement).backgroundColor);
    if (acc[3] < 0.99) acc = [255, 255, 255, 1];
    for (const l of layers.reverse()) acc = over(l, acc);
    return acc;
  };
  const lum = (c: RGBA): number => {
    const f = (v: number): number => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
  };
  const out: string[] = [];
  const seen = new Set<string>();
  for (const el of Array.from(document.querySelectorAll<HTMLElement>('[data-slot=badge], button:not(:disabled)'))) {
    const r = el.getBoundingClientRect();
    const text = (el.innerText || '').trim();
    if (r.width === 0 || r.height === 0 || !text || el.closest('.cm-editor') || el.closest('.sr-only')) continue;
    const bg = backdrop(el);
    const fg = over(parse(getComputedStyle(el).color), bg);
    const [hi, lo] = [Math.max(lum(fg), lum(bg)), Math.min(lum(fg), lum(bg))];
    const ratio = (hi + 0.05) / (lo + 0.05);
    const key = `${el.getAttribute('data-slot') ?? 'button'} "${text.slice(0, 24)}"`;
    if (ratio < 4.5 && !seen.has(key)) {
      seen.add(key);
      out.push(`${key} ${ratio.toFixed(2)}`);
    }
  }
  return out.slice(0, 12);
}

// ---- p17: routes (X08), the Overview and its inbox (X10), the queue and the Overview agree (X12), a11y follow-ups ----
const hashOf = (page: Page): string => new URL(page.url()).hash;

for (const w of WIDTHS) {
  describe(`p17 routes and Overview at ${w.width}px`, () => {
    let s: Seeded;
    before(async () => {
      s = await startServer();
    });
    after(async () => {
      await s?.close();
    });

    it('X08: reload keeps the view, the stack and the tab, and Back goes back one step', async () => {
      const { page, context, errors } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await page.getByRole('button', { name: 'Queue & Work Log', exact: true }).click();
        await page.getByText(/Active Work Queue/).waitFor();
        assert.equal(hashOf(page), '#/queue');
        await page.reload();
        await page.getByText(/Active Work Queue/).waitFor();
        await page.getByRole('button', { name: 'Stacks', exact: true }).click();
        await page.getByPlaceholder('Filter stacks by name...').fill('stack-16');
        await page.getByTitle('stack-16', { exact: true }).first().click();
        await openActions(page);
        assert.equal(hashOf(page), '#/stacks/stack-16');
        await page.getByRole('button', { name: /^Settings files/ }).click();
        assert.equal(hashOf(page), '#/stacks/stack-16/files');
        await page.reload();
        const sheet = page.getByRole('dialog', { name: 'stack-16', exact: true });
        await sheet.waitFor();
        await sheet.getByRole('button', { name: /^Settings files/ }).waitFor();
        assert.equal(await sheet.getByRole('button', { name: /^Settings files/ }).getAttribute('aria-current'), 'true');
        await sheet.locator('.cm-content').waitFor({ timeout: 6000 });
        assert.match(await sheet.locator('.cm-content').innerText(), /services:/, 'the compose text is in the editor after a reload, not an empty box');
        await shot(page, 'p17-stack-reloaded', w);
        await page.goBack();
        await sheet.waitFor({ state: 'detached' });
        assert.equal(hashOf(page), '#/stacks');
        await page.goBack();
        await page.getByText(/Active Work Queue/).waitFor();
        assert.equal(hashOf(page), '#/queue');
      } finally {
        await context.close();
      }
      assert.deepEqual(errors, []);
    });

    it('X08: a link to #/stacks/<name>/<tab> opens that stack on that tab, and an unknown stack says so', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(`${s.url}/#/stacks/stack-16/images`);
        const sheet = page.getByRole('dialog', { name: 'stack-16', exact: true });
        await sheet.waitFor();
        assert.equal(await sheet.getByRole('button', { name: /^Images \(\d+\) & Logs/ }).getAttribute('aria-current'), 'true');
        await page.goto(`${s.url}/#/stacks/no-such-stack`);
        await page.getByText(/no-such-stack.*not found/i).waitFor();
        assert.equal(hashOf(page), '#/stacks');
        assert.equal(await page.getByRole('dialog').count(), 0);
      } finally {
        await context.close();
      }
    });

    it('X08: Back from a stack with unsaved edits asks first and stays on the stack when you keep editing', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await openStack(page, 'stack-12');
        await page.getByRole('button', { name: /^Settings files \(\d+\)/ }).click();
        await page.getByRole('button', { name: 'docker-compose.yml', exact: true }).first().click();
        await page.locator('.cm-content').click();
        await page.keyboard.type('\n# unsaved by route');
        await page.getByTestId('files-dirty-dot').waitFor();
        await page.goBack();
        const ask = page.getByRole('dialog', { name: /Discard unsaved changes/ });
        await ask.waitFor({ timeout: 4000 });
        await ask.getByRole('button', { name: 'Keep editing' }).click();
        assert.match(hashOf(page), /^#\/stacks\/stack-12/);
        assert.match(await page.locator('.cm-content').innerText(), /# unsaved by route/);
      } finally {
        await context.close();
      }
    });

    it('X12: the headline never says 0 while a job is escalated, and the escalated job has Retry and Dismiss on the Overview', async () => {
      const { page, context, errors } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        const h1 = page.getByRole('heading', { level: 1 });
        await h1.waitFor();
        const text = await h1.innerText();
        assert.doesNotMatch(text, /\b0 container/);
        assert.match(text, /1 escalated job/);
        const item = page.getByTestId('escalated-item');
        assert.equal(await item.count(), 1);
        await item.getByRole('button', { name: 'Retry' }).waitFor();
        await item.getByRole('button', { name: 'Dismiss' }).waitFor();
        await page.locator('.recharts-surface').first().waitFor();
        await shot(page, 'p17-overview-escalated', w);
        assert.deepEqual(await seriousA11y(page), []);
      } finally {
        await context.close();
      }
      assert.deepEqual(errors, []);
    });

    it('X12: the queue page lists the escalated job with Retry and Dismiss, and the Overview and the queue agree after each', async () => {
      const fresh = await startServer();
      const { page, context } = await openPage(browser, fresh, w);
      try {
        await page.goto(fresh.url);
        await page.getByRole('button', { name: 'Queue & Work Log', exact: true }).click();
        const item = page.getByTestId('escalated-item');
        await item.waitFor();
        assert.equal(await item.count(), 1);
        await shot(page, 'p17-queue-escalated', w);
        assert.deepEqual(await seriousA11y(page), []);
        await item.getByRole('button', { name: 'Retry' }).click();
        await page.getByTestId('escalated-item').waitFor({ state: 'detached' });
        const rows = fresh.db.listQueue().filter((q) => q.stackName === 'stack-04');
        assert.equal(rows.filter((q) => q.status === 'escalated').length, 0);
        assert.equal(rows.filter((q) => q.status === 'pending' || q.status === 'running').length, 1, 'Retry queued one new job');
        await page.getByRole('button', { name: 'Overview', exact: true }).click();
        assert.doesNotMatch(await page.getByRole('heading', { level: 1 }).innerText(), /escalated/);
        // an escalated job again, dismissed from the Overview
        const again = fresh.db.listQueue().find((q) => q.stackName === 'stack-04' && (q.status === 'pending' || q.status === 'running'));
        assert.ok(again);
        fresh.db.updateQueueItem(again.id, { status: 'escalated', lastError: 'still failing' });
        await page.reload();
        await page.getByTestId('escalated-item').getByRole('button', { name: 'Dismiss' }).click();
        await page.getByTestId('escalated-item').waitFor({ state: 'detached' });
        assert.equal(fresh.db.listQueue().filter((q) => q.status === 'escalated').length, 0);
        assert.equal(await page.getByRole('heading', { level: 1 }).innerText(), 'Silence is operational.');
      } finally {
        await context.close();
        await fresh.close();
      }
    });

    it('Dismiss all closes every escalated job at once, after a confirm, and the ✕ on one still dismisses it', async () => {
      const fresh = await startServer();
      const { page, context } = await openPage(browser, fresh, w);
      try {
        for (const name of ['stack-05', 'stack-06']) {
          const job = fresh.db.enqueue({ stackName: name, containerName: null, kind: 'manual-task', summary: 'old failure', payload: {}, actor: 'admin' });
          assert.ok(job);
          fresh.db.updateQueueItem(job.id, { status: 'escalated', lastError: 'Sandbox not started' });
        }
        await page.goto(fresh.url);
        await page.getByRole('button', { name: 'Queue & Work Log', exact: true }).click();
        await page.getByTestId('escalated-item').first().waitFor();
        const n = await page.getByTestId('escalated-item').count();
        assert.ok(n >= 3);
        await shot(page, 'dismiss-all-queue', w);
        await page.getByTestId('escalated-item').first().getByRole('button', { name: 'Dismiss' }).click();
        await page.waitForFunction((k) => document.querySelectorAll('[data-testid="escalated-item"]').length === k, n - 1);
        await page.getByRole('button', { name: /^Dismiss all \(\d+\)$/ }).click();
        await page.getByRole('dialog', { name: /Dismiss all \d+ escalated jobs/ }).getByRole('button', { name: 'Dismiss jobs' }).click();
        await page.getByTestId('escalated-item').first().waitFor({ state: 'detached' });
        assert.equal(fresh.db.listQueue().filter((q) => q.status === 'escalated').length, 0);
        assert.equal(fresh.db.listWorkLogs(50).filter((l) => l.summary.endsWith('(Dismiss all)')).length, n - 1);
      } finally {
        await context.close();
        await fresh.close();
      }
    });

    it('X10: the Overview and the Stacks list count the same stacks as needing attention', async () => {
      const fresh = await startServer();
      const stack = fresh.db.listStacks().find((x) => x.name === 'stack-08');
      assert.ok(stack);
      // an exited container with a non-zero code: the Stacks list calls it an issue; the old server count did not
      const c = stack.containers[0];
      assert.ok(c);
      fresh.db.upsertDiscoveredContainers([{ ...c, state: 'exited', exitCode: 137, health: 'none' }]);
      const { page, context } = await openPage(browser, fresh, w);
      try {
        await page.goto(fresh.url);
        await page.getByRole('button', { name: 'Stacks', exact: true }).waitFor();
        await page.getByRole('button', { name: 'Stacks', exact: true }).click();
        await openTools(page);
        const listed = await page.getByText(/^issue \(\d+\)$/).first().innerText();
        const n = Number(/\((\d+)\)/.exec(listed)?.[1]);
        assert.ok(n >= 1, `the Stacks list shows an issue (${listed})`);
        // every row falls in exactly one bucket, and a loose container that died is not shown as an "issue"
        const total = fresh.db.listStacks().length;
        const count = async (label: string) => Number(/\((\d+)\)/.exec(await page.getByRole('button', { name: new RegExp(`^${label} \\(\\d+\\)$`) }).innerText())?.[1]);
        const buckets = (await count('issue')) + (await count('ok')) + (await count('down')) + (await count('loose'));
        assert.equal(buckets, total, 'issue + ok + down + loose = every row');
        assert.equal(await count('loose'), 2);
        await page.getByPlaceholder(/Filter stacks/).fill('loose-2');
        const row = page.getByRole('row').filter({ hasText: 'loose-2' });
        await row.waitFor();
        assert.doesNotMatch(await row.innerText(), /\bissue\b/, 'loose-2 is not an issue');
        assert.match(await row.innerText(), /\bloose\b/);
        await page.getByPlaceholder(/Filter stacks/).fill('');
        await page.getByRole('button', { name: 'Overview', exact: true }).click();
        const head = await page.getByRole('heading', { level: 1 }).innerText();
        assert.match(head, new RegExp(`^${n} stack\\(s\\) need attention`), `Overview says: ${head}`);
        await page.getByRole('button', { name: /^Fleet Health/ }).first().click();
        const dlg = page.getByRole('dialog', { name: /Fleet Health Breakdown/ });
        await dlg.waitFor();
        assert.match(await dlg.innerText(), /stack-08/);
      } finally {
        await context.close();
        await fresh.close();
      }
    });

    // ---- p17 review round 1 ----
    it('X08 (review P2): a path link /stacks/<name> opens that stack, and the address becomes #/stacks/<name>', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(`${s.url}/stacks/stack-16`);
        await page.getByRole('dialog', { name: 'stack-16', exact: true }).waitFor({ timeout: 6000 });
        const u = new URL(page.url());
        assert.equal(`${u.pathname}${u.hash}`, '/#/stacks/stack-16');
      } finally {
        await context.close();
      }
    });

    it('X10 (review P2): a loose container that died is its own line, never counted as a stack needing attention', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        const h1 = page.getByRole('heading', { level: 1 });
        await h1.waitFor();
        assert.equal(await h1.innerText(), '1 escalated job(s) need you', 'loose-2 exited with code 1 and is not in the headline');
        const loose = page.getByTestId('loose-status');
        assert.match(await loose.innerText(), /loose-2/);
        assert.match(await page.getByRole('button', { name: /^Fleet Health/ }).first().innerText(), /0 need attention/);
        await page.getByRole('button', { name: 'Stacks', exact: true }).click();
        await openTools(page);
        await page.getByText(/^issue \(\d+\)$/).first().waitFor();
        assert.equal(await page.getByText(/^issue \(\d+\)$/).first().innerText(), 'issue (0)');
        await page.getByPlaceholder(/Filter stacks/).fill('loose-2');
        const bad = page.getByRole('row').filter({ hasText: 'loose-2' });
        await bad.waitFor();
        assert.match(await bad.innerText(), /loose · not running/, 'the row says it is not running, in a loose label, not "issue"');
        assert.doesNotMatch(await bad.innerText(), /\bissue\b/);
        await shot(page, 'x11-stacks-list-loose', w);
      } finally {
        await context.close();
      }
    });

    it('X12 (review P3): the Active Queue card counts a deferred job, as the Queue page does', async () => {
      const fresh = await startServer();
      const { page, context } = await openPage(browser, fresh, w);
      try {
        const job = fresh.db.enqueue({ stackName: 'stack-10', kind: 'health-fix', summary: 'held by the 24h limit' });
        assert.ok(job);
        fresh.db.updateQueueItem(job.id, { status: 'deferred', deferredUntil: new Date(Date.now() + 3600_000).toISOString() });
        await page.goto(fresh.url);
        const card = page.getByRole('button', { name: /^Active Queue/ }).first();
        await card.waitFor();
        await page.getByText(/^deferred until /).first().waitFor();
        assert.match(await card.innerText(), /Active Queue\s+1\b/);
        await page.getByRole('button', { name: 'Queue & Work Log', exact: true }).click();
        await page.getByText('Active Work Queue (1)').waitFor();
      } finally {
        await context.close();
        await fresh.close();
      }
    });

    it('X10 (review P3): the Agent step is done when the server has a provider key, and says the agent does nothing until then', async () => {
      const keep = { a: process.env.ANTHROPIC_API_KEY, o: process.env.OPENAI_API_KEY };
      delete process.env.ANTHROPIC_API_KEY;
      delete process.env.OPENAI_API_KEY;
      const fresh = await startServer();
      const { page, context } = await openPage(browser, fresh, w);
      try {
        await page.goto(fresh.url);
        const step = page.getByRole('region', { name: 'Getting started' }).locator('li').filter({ hasText: 'Agent' });
        await step.waitFor();
        assert.match(await step.innerText(), /does nothing until/i);
        assert.equal(await page.getByRole('button', { name: 'Agent is set up' }).count(), 0, 'no owner tick: the server knows');
        process.env.ANTHROPIC_API_KEY = 'sk-test-not-real';
        await page.reload();
        await step.waitFor();
        assert.match(await step.innerText(), /done/i);
      } finally {
        for (const [k, v] of [['ANTHROPIC_API_KEY', keep.a], ['OPENAI_API_KEY', keep.o]] as const) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
        await context.close();
        await fresh.close();
      }
    });

    it('X08 (review round 2): a stack opened from the plain escalated link: Back, Discard, Back lands before it, not on it', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await page.getByRole('button', { name: 'Queue & Work Log', exact: true }).click();
        await page.getByRole('button', { name: 'Overview', exact: true }).click();
        await page.getByTestId('escalated-item').getByRole('link', { name: 'stack-04' }).click();
        await page.getByRole('dialog', { name: 'stack-04', exact: true }).waitFor();
        await page.getByRole('button', { name: /^Settings files \(\d+\)/ }).click();
        await page.getByRole('button', { name: 'docker-compose.yml', exact: true }).first().click();
        await page.locator('.cm-content').click();
        await page.keyboard.type('\n# unsaved by link');
        await page.getByTestId('files-dirty-dot').waitFor();
        await page.goBack();
        const ask = page.getByRole('dialog', { name: /Discard unsaved changes/ });
        await ask.waitFor({ timeout: 4000 });
        await ask.getByRole('button', { name: 'Discard', exact: true }).click();
        await page.getByRole('dialog', { name: 'stack-04', exact: true }).waitFor({ state: 'detached' });
        await page.goBack();
        await page.waitForTimeout(300);
        assert.equal(hashOf(page), '#/queue', 'the second Back reaches the page before the Overview');
        assert.equal(await page.getByRole('dialog', { name: 'stack-04', exact: true }).count(), 0);
      } finally {
        await context.close();
      }
    });

    it('X08 (review P3): after Discard on a Back, the next Back goes to the page before, not to the stack just left', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await openStack(page, 'stack-12');
        await page.getByRole('button', { name: /^Settings files \(\d+\)/ }).click();
        await page.getByRole('button', { name: 'docker-compose.yml', exact: true }).first().click();
        await page.locator('.cm-content').click();
        await page.keyboard.type('\n# unsaved by back');
        await page.getByTestId('files-dirty-dot').waitFor();
        await page.goBack();
        const ask = page.getByRole('dialog', { name: /Discard unsaved changes/ });
        await ask.waitFor({ timeout: 4000 });
        await ask.getByRole('button', { name: 'Discard', exact: true }).click();
        await page.getByRole('dialog', { name: 'stack-12', exact: true }).waitFor({ state: 'detached' });
        assert.equal(hashOf(page), '#/stacks');
        await page.goBack();
        await page.waitForTimeout(300);
        assert.doesNotMatch(hashOf(page), /stack-12/, 'a second Back does not return to the stack that was left');
        assert.equal(await page.getByRole('dialog', { name: 'stack-12', exact: true }).count(), 0);
      } finally {
        await context.close();
      }
    });

    it('p17 (g): Escape, then a Tab that indents after the window has passed, gives the first Escape back', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await page.getByRole('button', { name: 'Stacks', exact: true }).click();
        await page.getByRole('button', { name: 'New Stack' }).click();
        const dialog = page.getByRole('dialog', { name: /Create New Compose Stack/ });
        const content = dialog.locator('.cm-content');
        await content.waitFor();
        await content.click();
        await page.keyboard.press('Escape');
        await page.waitForTimeout(2300); // CodeMirror's own two-second window for Escape then Tab has gone
        await page.keyboard.press('Tab'); // so this Tab indents; it is a key like any other
        await page.keyboard.press('Escape');
        await page.waitForTimeout(200);
        assert.equal(await dialog.count(), 1, 'the next Escape in the editor is a first Escape again, and does not close the dialog');
      } finally {
        await context.close();
      }
    });

    it('p17 (h): a link in running text keeps its own size; a link on its own is 44 px', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await page.getByRole('heading', { level: 1 }).waitFor();
        const sizes = await page.evaluate(() => {
          const host = document.createElement('div');
          host.innerHTML = '<p id="t1">See <a id="inline" href="#/docs">the docs</a> for more.</p><div><a id="alone" href="#/docs">Docs link</a></div>';
          document.body.appendChild(host);
          const out = { inline: document.getElementById('inline')?.getBoundingClientRect().height ?? 0, alone: document.getElementById('alone')?.getBoundingClientRect().height ?? 0 };
          host.remove();
          return out;
        });
        if (w.width < 1024) {
          assert.ok(sizes.alone >= 43.5, `a link on its own is 44 px (${sizes.alone})`);
          assert.ok(sizes.inline < 43.5, `a link in a sentence is not stretched (${sizes.inline})`);
        } else {
          assert.ok(sizes.inline < 43.5 && sizes.alone < 43.5);
        }
      } finally {
        await context.close();
      }
    });

    it('X10: a first-run strip names three steps, hides each as it is done, and the inbox is calm', async () => {
      const fresh = await startServer();
      const { page, context, errors } = await openPage(browser, fresh, w);
      try {
        await page.goto(fresh.url);
        const strip = page.getByRole('region', { name: 'Getting started' });
        await strip.waitFor();
        assert.equal(await strip.locator('li').count(), 3);
        await page.locator('.recharts-surface').first().waitFor();
        await shot(page, 'p17-overview-first-run', w);
        assert.deepEqual(await seriousA11y(page), []);
        // inbox: six rows then "Show all", a suggestion per row, a one-line meaning per tier, loose containers apart
        const inbox = page.getByTestId('inbox');
        assert.equal(await inbox.getByTestId('inbox-row').count(), 6);
        await inbox.getByRole('button', { name: /^Show all \d+/ }).click();
        const rows = await inbox.getByTestId('inbox-row').count();
        assert.equal(rows, fresh.db.listStacks().filter((x) => x.tier === 'unassigned' && x.composeFile !== null).length, 'every compose stack, none of the loose containers');
        assert.ok(rows > 6);
        const loose = page.getByTestId('loose-group');
        assert.match(await loose.innerText(), /loose-1/);
        assert.match(await loose.innerText(), /docker run|no Compose file/i);
        assert.equal(await inbox.getByTestId('inbox-row').filter({ hasText: 'loose-1' }).count(), 0);
        const row3 = inbox.getByTestId('inbox-row').filter({ hasText: 'stack-03' });
        assert.equal(await row3.getByRole('button', { name: 'Agent checks each one', exact: true }).getAttribute('data-suggested'), 'true');
        for (const tier of ['auto-all', 'auto-minor', 'agent-only', 'pinned']) assert.match(await inbox.innerText(), new RegExp(`${tier}[^\\n]*\\S`));
        // accept every suggestion, then undo it
        await inbox.getByRole('button', { name: 'Accept all suggestions' }).click();
        await page.getByRole('button', { name: /^Undo/ }).waitFor();
        assert.equal(fresh.db.getStack('stack-03')?.tier, 'agent-only');
        assert.equal(fresh.db.getStack('stack-04')?.tier, 'auto-minor');
        assert.equal(fresh.db.getStack('loose-1')?.tier, 'unassigned');
        await page.getByRole('button', { name: /^Undo/ }).click();
        await page.getByRole('button', { name: /^Undo/ }).waitFor({ state: 'detached' });
        await page.getByTestId('inbox').waitFor();
        await page.waitForFunction(() => document.querySelectorAll('[data-testid=inbox-row]').length > 0);
        assert.equal(fresh.db.getStack('stack-03')?.tier, 'unassigned');
        assert.equal(fresh.db.getStack('stack-04')?.tier, 'unassigned');
        // step 2 done: an alert channel; step 1 done: nothing unassigned
        fresh.db.updateSettings({ genericWebhookUrl: 'https://hooks.example.invalid/x' });
        await page.reload();
        await strip.waitFor();
        assert.match(await strip.innerText(), /Alerts[\s\S]*done/i);
      } finally {
        await context.close();
        await fresh.close();
      }
      assert.deepEqual(errors, []);
    });

    it('X10: the strip is gone once the stacks are sorted, an alert is set and an agent provider has its key', async () => {
      const keep = process.env.ANTHROPIC_API_KEY;
      process.env.ANTHROPIC_API_KEY = 'sk-test-not-real';
      const fresh = await startServer();
      for (const st of fresh.db.listStacks()) fresh.db.updateStack(st.name, { tier: 'auto-minor' });
      fresh.db.updateSettings({ genericWebhookUrl: 'https://hooks.example.invalid/x' });
      const { page, context } = await openPage(browser, fresh, w);
      try {
        await page.goto(fresh.url);
        await page.getByRole('heading', { level: 1 }).waitFor();
        await page.getByRole('region', { name: 'Getting started' }).waitFor({ state: 'detached' });
        await page.locator('.recharts-surface').first().waitFor();
        await shot(page, 'p17-overview-quiet', w);
      } finally {
        if (keep === undefined) delete process.env.ANTHROPIC_API_KEY;
        else process.env.ANTHROPIC_API_KEY = keep;
        await context.close();
        await fresh.close();
      }
    });

    it('p17 (f): the KPI cards are buttons with no div inside', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await page.getByRole('button', { name: /^Fleet Health/ }).first().waitFor();
        assert.equal(await page.locator('button div').count(), 0);
      } finally {
        await context.close();
      }
    });

    it('p17 (c): the code editor follows the theme: Daylight is not a dark editor', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await page.getByRole('button', { name: 'Stacks', exact: true }).click();
        const classes: Record<string, string> = {};
        for (const theme of ['obsidian', 'daylight']) {
          await page.evaluate((t) => {
            document.documentElement.setAttribute('data-theme', t);
            document.documentElement.classList.toggle('dark', t !== 'daylight');
          }, theme);
          await page.getByRole('button', { name: 'New Stack' }).click();
          const editor = page.getByRole('dialog', { name: /Create New Compose Stack/ }).locator('.cm-editor');
          await editor.waitFor();
          classes[theme] = (await editor.getAttribute('class')) ?? '';
          await page.keyboard.press('Escape');
          await page.getByRole('dialog').waitFor({ state: 'detached' });
        }
        assert.notEqual(classes.obsidian, classes.daylight, `editor classes: ${JSON.stringify(classes)}`);
      } finally {
        await context.close();
      }
    });

    it('p17 (e): Tab in the editor indents, and the first Escape then Tab leaves it', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await page.getByRole('button', { name: 'Stacks', exact: true }).click();
        await page.getByRole('button', { name: 'New Stack' }).click();
        const content = page.getByRole('dialog', { name: /Create New Compose Stack/ }).locator('.cm-content');
        await content.waitFor();
        await content.click();
        await page.keyboard.press('Control+A');
        await page.keyboard.type('a:');
        await page.keyboard.press('Enter');
        await page.keyboard.press('Tab');
        await page.keyboard.type('b');
        assert.match(await content.innerText(), /a:\n\s+b/);
        await page.keyboard.press('Escape');
        await page.keyboard.press('Tab');
        assert.equal(await page.evaluate(() => !!document.activeElement?.closest('.cm-editor')), false, 'Tab after Escape moves focus out of the editor');
      } finally {
        await context.close();
      }
    });

    it('p17 carry (b): a hash typed in the address bar over unsaved edits asks, keeps the entry numbering, and Back still asks', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await openStack(page, 'stack-12');
        await page.getByRole('button', { name: /^Settings files \(\d+\)/ }).click();
        await page.getByRole('button', { name: 'docker-compose.yml', exact: true }).first().click();
        await page.locator('.cm-content').click();
        await page.keyboard.type('\n# unsaved typed hash');
        await page.getByTestId('files-dirty-dot').waitFor();
        await page.evaluate(() => {
          location.hash = '#/queue'; // what typing in the address bar does: no history number on the new entry
        });
        const ask = page.getByRole('dialog', { name: /Discard unsaved changes/ });
        await ask.waitFor({ timeout: 4000 });
        await ask.getByRole('button', { name: 'Keep editing' }).click();
        await ask.waitFor({ state: 'detached' });
        assert.match(hashOf(page), /^#\/stacks\/stack-12/, 'Keep editing stays on the stack');
        assert.match(await page.locator('.cm-content').innerText(), /# unsaved typed hash/);
        const numbers = await page.evaluate(() => (history.state as { i?: number } | null)?.i);
        assert.equal(typeof numbers, 'number', 'the entry the user is on carries a history number');
        await page.goBack();
        await ask.waitFor({ timeout: 4000 });
        await ask.getByRole('button', { name: 'Discard', exact: true }).click();
        await page.getByRole('dialog', { name: 'stack-12', exact: true }).waitFor({ state: 'detached' });
        assert.equal(hashOf(page), '#/stacks', 'Back lands on the page before the stack, not on the typed #/queue');
      } finally {
        await context.close();
      }
    });
  });
}

// ---- p17 branch 7: Settings (X13), Agents (X14), and two carried P3s ----
async function goTo(page: Page, view: string): Promise<void> {
  await page.getByRole('button', { name: view, exact: true }).click();
  await page.getByRole('heading', { level: 1 }).or(page.getByRole('heading', { level: 2 }).first()).first().waitFor();
}

for (const w of WIDTHS) {
  describe(`p17 Settings and Agents at ${w.width}px`, () => {
    let s: Seeded;
    before(async () => {
      s = await startServer();
    });
    after(async () => {
      await s?.close();
    });

    it('X13: a field says Saved after it saves', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await goTo(page, 'Settings');
        const field = page.getByLabel('Keep last N backups');
        await field.fill('7');
        await field.blur();
        await page.getByRole('status').filter({ hasText: /^Saved$/ }).first().waitFor({ timeout: 4000 });
        assert.equal(s.db.getSettings().defaultRetentionCount, 7);
        await shot(page, 'p17-settings-saved', w);
      } finally {
        await context.close();
      }
    });

    it('R34: a trusted writer is added and removed, each with a Saved tick; a bad pair is refused and kept in the boxes', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await goTo(page, 'Settings');
        const saved = page.getByRole('status').filter({ hasText: /^Saved$/ });
        const add = page.getByRole('button', { name: 'Add Writer' });
        assert.equal(await add.isDisabled(), true);
        await page.getByLabel('Stack that may write').fill('arcane');
        await page.getByLabel('Protected stack or folder').fill('not/absolute');
        await add.click();
        await page.getByRole('alert').filter({ hasText: /^Not saved/ }).waitFor({ timeout: 4000 });
        assert.equal(await page.getByLabel('Stack that may write').inputValue(), 'arcane');
        assert.deepEqual(s.db.getSettings().trustedWriters, []);
        await page.getByLabel('Protected stack or folder').fill('/opt/stacks/');
        await add.click();
        await saved.first().waitFor({ timeout: 4000 });
        assert.deepEqual(s.db.getSettings().trustedWriters, [{ writer: 'arcane', target: '/opt/stacks' }]);
        const remove = page.getByRole('button', { name: 'Remove arcane as a writer of /opt/stacks' });
        await remove.scrollIntoViewIfNeeded();
        await shot(page, 'r34-trusted-writer', w);
        await saved.first().waitFor({ state: 'detached', timeout: 6000 });
        await remove.click();
        await saved.first().waitFor({ timeout: 4000 });
        assert.deepEqual(s.db.getSettings().trustedWriters, []);
      } finally {
        await context.close();
      }
    });

    it('X13: the webhook secret is masked, Reveal shows it, Copy is there, and the snippet does not print it', async () => {
      const secret = s.db.getSettings().watcherWebhookSecret;
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await goTo(page, 'Settings');
        const box = page.getByLabel('Webhook secret');
        assert.equal(await box.getAttribute('type'), 'password');
        assert.ok(!(await page.locator('body').innerText()).includes(secret), 'the secret is not in the page text');
        await page.getByRole('button', { name: 'Copy secret' }).waitFor({ timeout: 4000 });
        await page.getByRole('button', { name: 'Reveal secret' }).click();
        assert.equal(await box.getAttribute('type'), 'text');
        await page.getByRole('button', { name: 'Hide secret' }).click();
        assert.equal(await box.getAttribute('type'), 'password');
      } finally {
        await context.close();
      }
    });

    it('X14: a failed System Prompt save says Not saved and never Saved', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await goTo(page, 'Agents & API');
        await page.route('**/api/settings', (route) => (route.request().method() === 'PATCH' ? route.fulfill({ status: 500, json: { error: 'disk full' } }) : route.continue()));
        await page.getByLabel('Agent prompt').fill('A new prompt that cannot be saved');
        await page.getByRole('button', { name: 'Save System Prompt' }).click();
        await page.getByRole('alert').filter({ hasText: /Not saved: disk full/ }).waitFor({ timeout: 4000 });
        assert.equal(await page.getByRole('status').filter({ hasText: /^Saved\.?$/ }).count(), 0, 'no Saved beside a failed save');
      } finally {
        await context.close();
      }
    });

    it('X13: a failed save of a switch, a theme or a test result is never silent; an unchanged blur sends nothing', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await goTo(page, 'Settings');
        let puts = 0; // settings saves (the app sends PATCH)
        await page.route('**/api/settings', (route) => {
          if (route.request().method() !== 'PATCH') return route.continue();
          puts++;
          return route.fulfill({ status: 500, json: { error: 'disk full' } });
        });
        // unchanged value: focus and leave
        const field = page.getByLabel('Keep last N backups');
        await field.focus();
        await field.blur();
        await page.waitForTimeout(400);
        assert.equal(puts, 0, 'a blur with the same value does not save');
        assert.equal(await page.getByRole('status').filter({ hasText: /^Saved$/ }).count(), 0);
        // a theme that fails to save
        await page.getByRole('button', { name: /^Duskwood/ }).click();
        await page.getByRole('alert').filter({ hasText: /Not saved: disk full/ }).waitFor({ timeout: 4000 });
        // a switch that fails to save
        await page.getByLabel('Operator API').click();
        // beside the switch itself, so the theme's alert above cannot pass this step
        await page.getByLabel('Operator API').locator('xpath=..').getByRole('alert').filter({ hasText: /Not saved: disk full/ }).waitFor({ timeout: 4000 });
        // a good Test Alert whose result cannot be saved
        await page.route('**/api/notifications/test', (route) => route.fulfill({ json: { ok: true, status: { ok: true, at: new Date().toISOString(), message: 'Delivered.' }, settings: {} } }));
        await page.getByRole('button', { name: 'Test Alert' }).click();
        await page.getByRole('alert').filter({ hasText: /could not be saved: disk full/ }).first().waitFor({ timeout: 4000 });
      } finally {
        await context.close();
      }
    });

    it('X13: Test Alert with no URL says what to do, in a sentence', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await goTo(page, 'Settings');
        await page.getByRole('button', { name: 'Test Alert' }).click();
        const alert = page.getByRole('alert').filter({ hasText: /Paste a Discord webhook URL/ });
        await alert.waitFor({ timeout: 4000 });
        assert.doesNotMatch(await alert.innerText(), /Request failed|400/);
      } finally {
        await context.close();
      }
    });

    it('U01, U05, U08: each alert channel, the heartbeat and the weekly summary save, test and survive a reload', async () => {
      const { page, context } = await openPage(browser, s, w);
      const card = page.getByTestId('alert-ntfy').locator('xpath=ancestor::*[.//*[@data-testid="weekly-digest"]][1]');
      const boxes = [
        { id: 'ntfy', field: 'ntfy topic URL', value: 'https://ntfy.example.com/quietus', test: 'Test ntfy' },
        { id: 'gotify', field: 'Gotify server URL', value: 'https://gotify.example.com', test: 'Test Gotify' },
        { id: 'apprise', field: 'Apprise API URL', value: 'http://apprise:8000/notify/key', test: 'Test Apprise' },
        { id: 'heartbeat', field: 'Heartbeat URL', value: 'https://uptime.example.com/api/push/abc', test: 'Test heartbeat' },
      ];
      const saves = () => page.waitForResponse((r) => r.url().endsWith('/api/settings') && r.request().method() === 'PATCH' && r.ok());
      const put = async (field: string, value: string) => {
        const saved = saves();
        await page.getByLabel(field, { exact: true }).fill(value);
        await page.getByLabel(field, { exact: true }).blur();
        await saved;
      };
      try {
        await page.goto(s.url);
        await goTo(page, 'Settings');
        const digest = page.getByTestId('weekly-digest');
        let saved = saves();
        await digest.getByLabel('Weekly summary').click();
        await saved;
        await digest.getByText(/Fill in one of the channels above first/).waitFor({ timeout: 4000 });

        for (const b of boxes) await put(b.field, b.value);
        await put('Gotify token', 'app-token');
        assert.equal(await page.getByLabel('Gotify token').getAttribute('type'), 'password', 'a token is never shown');
        assert.equal(await page.getByLabel('Heartbeat URL').getAttribute('type'), 'password', 'a push address holds its key');
        await digest.getByText(/One message a week through the channels above/).waitFor({ timeout: 4000 });

        // each button tests its own channel; the answer lands in its own box and nowhere else
        const asked: string[] = [];
        await page.route('**/api/notifications/test', (route) => {
          const body = route.request().postData() ?? '';
          asked.push(boxes.find((b) => body.includes(`"${b.id}"`))?.id ?? body);
          const ok = !body.includes('"gotify"');
          return route.fulfill({ json: { ok, status: { ok, at: new Date().toISOString(), message: ok ? 'Delivered.' : 'The server answered 401.' }, settings: {} } });
        });
        for (const b of boxes) {
          saved = saves();
          await page.getByRole('button', { name: b.test }).click();
          await saved;
          await page.getByTestId(`alert-${b.id}`).getByText(b.id === 'gotify' ? /Failed: The server answered 401/ : /^Connected/).waitFor({ timeout: 4000 });
        }
        assert.deepEqual(asked, boxes.map((b) => b.id));

        await page.reload();
        await goTo(page, 'Settings');
        for (const b of boxes) assert.equal(await page.getByLabel(b.field, { exact: true }).inputValue(), b.value, `${b.field} is kept`);
        assert.equal(await page.getByLabel('Weekly summary').getAttribute('aria-checked'), 'true');
        await page.getByTestId('alert-gotify').getByText(/Failed: The server answered 401/).waitFor({ timeout: 4000 });
        assert.equal(await sidewaysOverflow(page), 0, 'no sideways scroll');
        await page.getByRole('button', { name: 'Turn on alerts', disabled: false }).waitFor({ timeout: 4000 });
        assert.deepEqual(await seriousA11y(page), []);
        await card.scrollIntoViewIfNeeded();
        await shot(page, 'alert-channels', w);

        // leave the shared server as it was
        for (const b of boxes) await put(b.field, '');
        await put('Gotify token', '');
        saved = saves();
        await page.getByLabel('Weekly summary').click();
        await saved;
      } finally {
        await context.close();
      }
    });

    it('U08: alerts on this device: turn on, switch, test, tap through to the stack, and signing out turns them off', async () => {
      const { page, context } = await openPage(browser, s, w);
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      const row = () => s.db.sqlite.prepare('SELECT username, problems, successes FROM push_subscriptions').all().map((r) => ({ ...r }));
      try {
        await context.grantPermissions(['notifications'], { origin: s.url });
        // The browser's own sign-up needs its maker's servers; everything after it is real. Text, not a function: tsx
        // wraps named functions in a helper the page does not have.
        await context.addInitScript({
          content: `
            const KEY = 'test-push-sub';
            const make = (key) => ({
              endpoint: 'https://fcm.googleapis.com/fcm/send/browser-test',
              options: { applicationServerKey: Uint8Array.from(atob(key), (c) => c.charCodeAt(0)).buffer },
              toJSON: () => ({ keys: { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'A'.repeat(22) } }),
              unsubscribe: async () => (localStorage.removeItem(KEY), true),
            });
            PushManager.prototype.getSubscription = async () => (localStorage.getItem(KEY) ? make(localStorage.getItem(KEY)) : null);
            PushManager.prototype.subscribe = async (o) => {
              localStorage.setItem(KEY, btoa(String.fromCharCode(...o.applicationServerKey)));
              return make(localStorage.getItem(KEY));
            };`,
        });
        await page.goto(s.url);
        await goTo(page, 'Settings');
        const card = page.getByTestId('phone-alerts');
        assert.equal(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length), 0, 'no service worker until alerts are on');
        await card.getByRole('button', { name: 'Turn on alerts' }).click();
        await card.getByRole('button', { name: 'Turn off' }).waitFor({ timeout: 8000 });
        assert.deepEqual(row(), [{ username: 'admin', problems: 1, successes: 0 }]);
        await card.getByLabel('Updates and fixes that worked').click();
        await card.locator('[role=switch][aria-label="Updates and fixes that worked"][aria-checked=true]').waitFor({ timeout: 4000 });
        assert.deepEqual(row(), [{ username: 'admin', problems: 1, successes: 1 }]);
        await card.getByRole('button', { name: 'Send a test alert' }).click();
        await card.getByText('Sent. It should show in a few seconds.').waitFor({ timeout: 4000 });
        assert.deepEqual(s.pushed, ['https://fcm.googleapis.com/fcm/send/browser-test']);
        assert.equal(await sidewaysOverflow(page), 0, 'no sideways scroll');
        assert.deepEqual(await seriousA11y(page), []);
        await card.scrollIntoViewIfNeeded();
        await shot(page, 'phone-alerts-on', w);

        // still on after a reload, with the switch as it was left
        await page.reload();
        await goTo(page, 'Settings');
        await card.locator('[role=switch][aria-label="Updates and fixes that worked"][aria-checked=true]').waitFor({ timeout: 4000 });

        // the service worker shows an alert, and a tap on it opens the stack in the open page
        const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker', { timeout: 4000 }));
        const shown = await worker.evaluate(async () => {
          const reg: ServiceWorkerRegistration = Reflect.get(globalThis, 'registration');
          const Push: new (type: string, init: { data: string }) => Event = Reflect.get(globalThis, 'PushEvent');
          globalThis.dispatchEvent(new Push('push', { data: JSON.stringify({ title: 'stack-04', body: 'An agent job gave up. This stack needs you', stack: 'stack-04', badge: 1 }) }));
          for (let i = 0; i < 40 && !(await reg.getNotifications()).length; i++) await new Promise((r) => setTimeout(r, 50));
          const [n] = await reg.getNotifications();
          const Tap: new (type: string, init: { notification: Notification }) => Event = Reflect.get(globalThis, 'NotificationEvent');
          if (n) globalThis.dispatchEvent(new Tap('notificationclick', { notification: n }));
          return n && { title: n.title, body: n.body, tag: n.tag };
        });
        assert.deepEqual(shown, { title: 'stack-04', body: 'An agent job gave up. This stack needs you', tag: 'stack-04' });
        await openActions(page, 4000);
        assert.equal(new URL(page.url()).hash, '#/stacks/stack-04');

        await page.goto(`${s.url}/#/settings`);
        await page.reload();
        await card.getByRole('button', { name: 'Turn off' }).waitFor({ timeout: 4000 });
        await page.getByRole('button', { name: 'Sign out' }).click();
        await page.getByLabel('Username').waitFor({ timeout: 4000 });
        assert.deepEqual(row(), [], 'signed out: this browser gets no more alerts');
        assert.deepEqual(errors, []);
      } finally {
        s.sessionToken = s.db.createSession('admin');
        await context.close();
      }
    });

    it('U08: where alerts cannot work, the card says what to do instead of offering a button', async () => {
      for (const [label, script, says] of [
        ['http', () => Object.defineProperty(window, 'isSecureContext', { value: false }), /need an https address/],
        ['iphone', () => {
          Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X)' });
          Reflect.deleteProperty(window, 'PushManager');
        }, /Add Quietus to your Home Screen first/],
        ['blocked', () => Object.defineProperty(Notification, 'permission', { value: 'denied' }), /This browser blocks alerts/],
      ] as const) {
        const { page, context } = await openPage(browser, s, w);
        try {
          await context.addInitScript(script);
          await page.goto(s.url);
          await goTo(page, 'Settings');
          const card = page.getByTestId('phone-alerts');
          await card.getByText(says).waitFor({ timeout: 4000 });
          assert.equal(await card.getByRole('button').count(), 0, label);
          if (label === 'iphone') {
            await card.scrollIntoViewIfNeeded();
            await shot(page, 'phone-alerts-home-screen', w);
          }
        } finally {
          await context.close();
        }
      }
    });

    it('U03: a backup says what came of trying it out, a bad one stands out, and the switch saves', async () => {
      const fresh = await startServer();
      const base = { stackName: 'stack-05', driver: 'postgres' as const, backend: 'zstd' as const, location: '/backups/stack-05/x/manifest.json', sizeBytes: 4_200_000, verified: true };
      const at = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
      fresh.db.addBackup({ ...base, id: 'u03-ok', fromTag: '16.4', createdAt: at(1), proof: { state: 'restored', at: at(1), detail: '2 databases loaded, 48 tables; 1 folder unpacked (312 files and folders)' } });
      fresh.db.addBackup({ ...base, id: 'u03-not', fromTag: '16.3', createdAt: at(4), proof: { state: 'not-tried', at: at(4), detail: "too little free space on Docker's disk to load the dump into a copy" } });
      fresh.db.addBackup({ ...base, id: 'u03-bad', fromTag: '16.2', createdAt: at(9), proof: { state: 'failed', at: at(2), detail: 'db-1.pgdump.zst cannot be read back, so it is damaged or cut short' } });
      const { page, context } = await openPage(browser, fresh, w);
      try {
        await page.goto(fresh.url);
        await page.getByText('Backup Snapshots').first().click();
        const list = page.getByRole('dialog', { name: 'Stored Backup Snapshots' });
        const bad = list.getByText(/^Could not be restored when tried 2d ago: db-1/);
        await bad.waitFor({ timeout: 4000 });
        await list.getByText(/^Restored in a throwaway copy 1d ago: 2 databases loaded, 48 tables/).waitFor();
        const quiet = list.getByText(/^Could not be tried out 4d ago/);
        const color = (l: typeof bad) => l.evaluate((el) => getComputedStyle(el).color);
        assert.notEqual(await color(bad), await color(quiet), 'the failed one looks like the others');
        assert.deepEqual(await seriousA11y(page), []);
        await shot(page, 'proof-overview', w);
        await page.keyboard.press('Escape');

        await page.getByRole('button', { name: 'Stacks', exact: true }).click();
        await page.getByPlaceholder('Filter stacks by name...').fill('stack-05');
        await page.getByTitle('stack-05', { exact: true }).first().click();
        const sheet = page.getByRole('dialog', { name: 'stack-05', exact: true });
        await sheet.getByText(/^Could not be restored when tried/).scrollIntoViewIfNeeded();
        assert.equal(await sidewaysOverflow(page), 0, 'no sideways scroll');
        assert.deepEqual(await seriousA11y(page), []);
        await shot(page, 'proof-stack', w);
        await page.keyboard.press('Escape');

        await goTo(page, 'Settings');
        const sw = page.getByRole('switch', { name: 'Try out every backup' });
        assert.equal(await sw.getAttribute('aria-checked'), 'true', 'on by default');
        await sw.click();
        await page.getByRole('status').filter({ hasText: /^Saved$/ }).first().waitFor({ timeout: 4000 });
        assert.equal(fresh.db.getSettings().proveBackups, false);
        await sw.scrollIntoViewIfNeeded();
        assert.equal(await sidewaysOverflow(page), 0, 'no sideways scroll');
        await shot(page, 'proof-setting', w);
      } finally {
        await context.close();
        await fresh.close();
      }
    });

    it('U07: a field a compose label sets says so and is off; a label mistake is shown; protected can still be switched', async () => {
      const fresh = await startServer();
      const labels = { 'quietus.tier': 'auto-minr', 'quietus.tags': 'media,window:02-05', 'quietus.backup': 'daily-03', 'quietus.probe': 'http://192.0.2.10:8080/health' };
      const all = fresh.db.listStacks();
      fresh.db.upsertDiscoveredContainers(all.flatMap((st) => st.containers.map((c) => (st.name === 'stack-16' ? { ...c, labels } : c))), all.map((st) => ({ name: st.name, composeFile: st.composeFile ?? 'compose.yaml' })));
      const { page, context } = await openPage(browser, fresh, w);
      try {
        await page.goto(fresh.url);
        await page.getByRole('button', { name: 'Stacks', exact: true }).click();
        await page.getByPlaceholder('Filter stacks by name...').fill('stack-16');
        await page.getByTitle('stack-16', { exact: true }).first().click();
        const sheet = page.getByRole('dialog', { name: 'stack-16', exact: true });
        await sheet.getByTestId('label-warnings').getByText(/"auto-minr" is not a tier, so the stack is unassigned/).waitFor({ timeout: 4000 });
        await sheet.getByText('Set by label quietus.tier').waitFor();
        await sheet.getByText('Set by label quietus.tags').waitFor();
        assert.ok(await sheet.locator('[data-choice="auto-all"]').isDisabled());
        assert.ok(await sheet.getByRole('button', { name: '#media', exact: true }).isDisabled());
        assert.equal(await sheet.getByRole('button', { name: 'Add Tag' }).count(), 0);
        assert.equal(await sheet.getByText(/backup:auto/).count(), 0, 'the tag that did nothing is gone');
        await sheet.getByTestId('label-warnings').scrollIntoViewIfNeeded();
        await shot(page, 'labels-policy', w);

        await sheet.locator('[data-choice="protected"][aria-pressed="false"]').click();
        await sheet.locator('[data-choice="protected"][aria-pressed="true"]').waitFor({ timeout: 4000 });
        assert.deepEqual(fresh.db.getStack('stack-16')?.tags, ['media', 'window:02-05', 'protected']);

        await sheet.getByTestId('advanced-settings').getByText(/^Advanced settings/).click();
        assert.ok(await sheet.getByPlaceholder('http://192.168.x.x:8080/health').isDisabled());
        assert.ok(await sheet.getByRole('button', { name: 'Auto-detect' }).isDisabled());
        await sheet.getByText('Set by label quietus.backup').scrollIntoViewIfNeeded();
        const test = await sheet.getByRole('button', { name: 'Test', exact: true }).boundingBox();
        assert.ok(test && test.x + test.width <= w.width, `the probe row fits: ${JSON.stringify(test)}`);
        assert.equal(await sidewaysOverflow(page), 0, 'no sideways scroll');
        assert.deepEqual(await seriousA11y(page), []);
        await shot(page, 'labels-advanced', w);
      } finally {
        await context.close();
        await fresh.close();
      }
    });

    it('X13: a wrong password says "Wrong username or password"', async () => {
      const { page, context } = await openPage(browser, s, w, true);
      try {
        await page.goto(s.url);
        await page.getByLabel('Username').fill(ADMIN.username);
        await page.getByLabel('Password', { exact: true }).fill('not the password');
        await page.getByRole('button', { name: 'Sign In' }).click();
        await page.getByText('Wrong username or password', { exact: true }).waitFor({ timeout: 4000 });
        assert.equal(await page.getByText(/invalid-credentials/).count(), 0);
      } finally {
        await context.close();
      }
    });

    it('X13: creating a key while the Operator API is off says it will not work yet; the hint goes when it is on', async () => {
      const fresh = await startServer();
      fresh.db.updateSettings({ operatorApiEnabled: false });
      const { page, context } = await openPage(browser, fresh, w);
      try {
        await page.goto(fresh.url);
        await goTo(page, 'Settings');
        const hint = page.getByText(/Turn on the Operator API/);
        await hint.waitFor({ timeout: 4000 });
        await shot(page, 'p17-settings-key-hint', w);
        await page.getByLabel('Operator API').click();
        await hint.waitFor({ state: 'detached', timeout: 4000 });
      } finally {
        await context.close();
        await fresh.close();
      }
    });

    it('X13: revoked keys are behind a toggle', async () => {
      const fresh = await startServer();
      const live = fresh.db.createOperatorApiKey({ name: 'live-key', scope: 'read', allowEnvAccess: false });
      const dead = fresh.db.createOperatorApiKey({ name: 'dead-key', scope: 'read', allowEnvAccess: false });
      fresh.db.revokeOperatorApiKey(dead.record.id);
      assert.ok(live.record.id);
      const { page, context } = await openPage(browser, fresh, w);
      try {
        await page.goto(fresh.url);
        await goTo(page, 'Settings');
        await page.getByText('live-key', { exact: true }).waitFor();
        assert.equal(await page.getByText('dead-key', { exact: true }).count(), 0, 'a revoked key is hidden');
        await page.getByRole('button', { name: /^Show revoked \(1\)$/ }).click();
        await page.getByText('dead-key', { exact: true }).waitFor({ timeout: 4000 });
        await page.getByRole('button', { name: /^Hide revoked/ }).click();
        assert.equal(await page.getByText('dead-key', { exact: true }).count(), 0);
      } finally {
        await context.close();
        await fresh.close();
      }
    });

    it('X13: config import shows a server-checked preview first; Cancel changes nothing, Apply applies; the preview passes axe, 44 px and has shots', async () => {
      const fresh = await startServer();
      const before = fresh.db.getSettings().defaultRetentionCount;
      const doc = JSON.parse(JSON.stringify(fresh.db.exportConfig())) as { settings: Record<string, unknown> };
      doc.settings.defaultRetentionCount = before + 3;
      const file = path.join(fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/tmp', 'p17-import-')), 'quietus-config.json');
      fs.writeFileSync(file, JSON.stringify(doc));
      const { page, context } = await openPage(browser, fresh, w);
      try {
        await page.goto(fresh.url);
        await goTo(page, 'Settings');
        await page.getByLabel('Config file to import').setInputFiles(file);
        const dlg = page.getByRole('dialog', { name: /Import preview/ });
        await dlg.waitFor({ timeout: 6000 });
        await dlg.getByText('Keep last N backups').waitFor({ timeout: 6000 }); // the preview loads after the dialog opens
        assert.match(await dlg.innerText(), /Keep last N backups/);
        assert.doesNotMatch(await dlg.innerText(), /defaultRetentionCount/);
        assert.match(await dlg.innerText(), new RegExp(`${before}.*${before + 3}`, 's'));
        await shot(page, 'p17-import-preview', w);
        assert.deepEqual((await seriousA11y(page)).map((v) => a11yKey('import preview', v)), []);
        if (w.width < 768) assert.deepEqual(await smallControls(page), []);
        assert.equal(await sidewaysOverflow(page), 0);
        await dlg.getByRole('button', { name: 'Cancel' }).click();
        await dlg.waitFor({ state: 'detached' });
        assert.equal(fresh.db.getSettings().defaultRetentionCount, before, 'Cancel writes nothing');
        await page.getByLabel('Config file to import').setInputFiles(file);
        await dlg.waitFor({ timeout: 6000 });
        await dlg.getByRole('button', { name: 'Apply import' }).click();
        for (let i = 0; i < 40 && fresh.db.getSettings().defaultRetentionCount === before; i++) await page.waitForTimeout(100);
        assert.equal(fresh.db.getSettings().defaultRetentionCount, before + 3, 'Apply writes it');
      } finally {
        await context.close();
        await fresh.close();
      }
    });

    it('X13: a file that is not a config says so in a sentence and offers nothing to apply', async () => {
      const file = path.join(fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/tmp', 'p17-import-')), 'bad.json');
      fs.writeFileSync(file, '{"settings": {"maxBatchSize": "nine"}}');
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await goTo(page, 'Settings');
        await page.getByLabel('Config file to import').setInputFiles(file);
        const dlg = page.getByRole('dialog', { name: /Import preview/ });
        await dlg.waitFor({ timeout: 6000 });
        // The server's answer arrives after the dialog opens; "no Apply button" means nothing before it.
        const problem = dlg.getByRole('alert');
        await problem.waitFor({ timeout: 6000 });
        assert.match(await problem.innerText(), /cannot be imported|not a valid/i);
        assert.equal(await dlg.getByRole('button', { name: 'Apply import' }).count(), 0);
      } finally {
        await context.close();
      }
    });

    it('X14: the four levels are a table, widening asks first, and Reset to defaults puts them back', async () => {
      const fresh = await startServer();
      const { page, context } = await openPage(browser, fresh, w);
      try {
        await page.goto(fresh.url);
        await goTo(page, 'Agents & API');
        const table = page.getByRole('table', { name: /What each level may do/ });
        await table.waitFor({ timeout: 4000 });
        for (const lv of ['L0', 'L1', 'L2', 'L3']) await table.getByRole('columnheader', { name: new RegExp(`^${lv}`) }).waitFor();
        await shot(page, 'p17-agents-levels', w);
        const l3 = await table.getByRole('columnheader', { name: /^L3/ }).boundingBox();
        assert.ok(l3 && l3.x >= 0 && l3.x + l3.width <= w.width, `the L3 column is on screen at ${w.width}px (right edge ${l3 ? l3.x + l3.width : 'none'})`);
        assert.deepEqual((await seriousA11y(page)).map((v) => a11yKey('agents', v)), []);
        const cell = table.getByRole('switch', { name: 'L0 may stack.restart' });
        assert.equal(await cell.getAttribute('aria-checked'), 'false');
        await cell.click();
        const ask = page.getByRole('dialog', { name: /Let L0 stack\.restart/ });
        await ask.waitFor({ timeout: 4000 });
        await shot(page, 'p17-agents-widen-ask', w);
        assert.deepEqual((await seriousA11y(page)).map((v) => a11yKey('widen ask', v)), []);
        await ask.getByRole('button', { name: 'Cancel' }).click();
        await ask.waitFor({ state: 'detached' });
        assert.ok(!fresh.db.getSettings().apiTiers.find((t) => t.tier === 'L0')?.allowedActions.includes('stack.restart'), 'Cancel keeps it off');
        await cell.click();
        await ask.getByRole('button', { name: /^Allow/ }).click();
        for (let i = 0; i < 40 && !fresh.db.getSettings().apiTiers.find((t) => t.tier === 'L0')?.allowedActions.includes('stack.restart'); i++) await page.waitForTimeout(100);
        assert.ok(fresh.db.getSettings().apiTiers.find((t) => t.tier === 'L0')?.allowedActions.includes('stack.restart'), 'Allow turns it on');
        // narrowing never asks
        await table.getByRole('switch', { name: 'L1 may stack.backup' }).click();
        await page.waitForTimeout(300);
        assert.equal(await page.getByRole('dialog').count(), 0, 'turning one off asks nothing');
        await page.getByRole('button', { name: 'Reset to defaults' }).click();
        const reset = page.getByRole('dialog', { name: /Reset the four levels/ });
        await reset.waitFor({ timeout: 4000 });
        await reset.getByRole('button', { name: /^Reset/ }).click();
        for (let i = 0; i < 40 && fresh.db.getSettings().apiTiers.find((t) => t.tier === 'L0')?.allowedActions.includes('stack.restart'); i++) await page.waitForTimeout(100);
        const l0 = fresh.db.getSettings().apiTiers.find((t) => t.tier === 'L0')?.allowedActions ?? [];
        const l1 = fresh.db.getSettings().apiTiers.find((t) => t.tier === 'L1')?.allowedActions ?? [];
        assert.ok(!l0.includes('stack.restart'), 'L0 is back to read-only');
        assert.ok(l1.includes('stack.backup'), 'L1 has its backup back');
        if (w.width < 768) assert.deepEqual(await smallControls(page), []);
        assert.equal(await sidewaysOverflow(page), 0);
      } finally {
        await context.close();
        await fresh.close();
      }
    });

    it('X14: the provider chain has Up and Down; the order is saved and survives a reload', async () => {
      const fresh = await startServer();
      const first = fresh.db.getSettings().providerChain.map((p) => p.provider);
      assert.ok(first.length >= 2);
      const { page, context } = await openPage(browser, fresh, w);
      try {
        await page.goto(fresh.url);
        await goTo(page, 'Agents & API');
        await page.getByRole('button', { name: `Move ${first[0]} down` }).click();
        for (let i = 0; i < 40 && fresh.db.getSettings().providerChain[0]?.provider === first[0]; i++) await page.waitForTimeout(100);
        const saved = fresh.db.getSettings().providerChain.map((p) => p.provider);
        assert.deepEqual(saved.slice(0, 2), [first[1], first[0]]);
        await page.reload();
        await page.getByRole('button', { name: 'Agents & API', exact: true }).click();
        const order = await page.locator('[aria-label^="Model for "]').evaluateAll((els) => els.map((e) => (e.getAttribute('aria-label') ?? '').replace('Model for ', '')));
        assert.deepEqual(order.slice(0, 2), [first[1], first[0]]);
        assert.equal(await page.getByRole('button', { name: `Move ${first[1]} up` }).isDisabled(), true, 'the first one cannot go up');
        assert.match((await page.getByRole('button', { name: `Move ${first[1]} up` }).getAttribute('title')) ?? '', /first/i);
        await shot(page, 'p17-agents-chain', w);
        if (w.width < 768) assert.deepEqual(await smallControls(page), []);
      } finally {
        await context.close();
        await fresh.close();
      }
    });

    it('X14: every disabled option says why', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await goTo(page, 'Agents & API');
        await page.getByText(/sbx.*not available yet|not available yet.*sbx/i).first().waitFor({ timeout: 4000 });
        const unexplained = await page.evaluate(() =>
          Array.from(document.querySelectorAll<HTMLButtonElement>('button:disabled')).flatMap((b) => {
            const by = (b.getAttribute('aria-describedby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent?.trim() ?? '').join('');
            return by || (b.getAttribute('title') ?? '').trim() ? [] : [(b.innerText || b.getAttribute('aria-label') || '?').slice(0, 30)];
          }),
        );
        assert.deepEqual(unexplained, []);
      } finally {
        await context.close();
      }
    });

    it('X14: an off switch has at least 3:1 against what is behind it in every theme', async () => {
      const { page, context } = await openPage(browser, s, w);
      const bad: string[] = [];
      try {
        await page.goto(s.url);
        await goTo(page, 'Agents & API');
        await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; animation: none !important; }' });
        await page.evaluate('globalThis.__name = (f) => f'); // the test runner's transpiler wraps named helpers in __name
        for (const theme of ['sisyphus', 'obsidian', 'duskwood', 'midnight', 'forest', 'daylight']) {
          const found = await page.evaluate((t) => {
            document.documentElement.setAttribute('data-theme', t);
            document.documentElement.classList.toggle('dark', t !== 'daylight');
            const cv = document.createElement('canvas');
            cv.width = cv.height = 1;
            const ctx = cv.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D;
            const rgba = (c: string): number[] => {
              ctx.clearRect(0, 0, 1, 1);
              ctx.fillStyle = c;
              ctx.fillRect(0, 0, 1, 1);
              const d = ctx.getImageData(0, 0, 1, 1).data;
              return [d[0] ?? 0, d[1] ?? 0, d[2] ?? 0, (d[3] ?? 0) / 255];
            };
            const lum = (c: number[]): number => 0.2126 * f(c[0] ?? 0) + 0.7152 * f(c[1] ?? 0) + 0.0722 * f(c[2] ?? 0);
            const f = (v: number): number => ((v / 255) <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4);
            const mix = (top: number[], under: number[]): number[] => [0, 1, 2].map((i) => (top[i] ?? 0) * (top[3] ?? 1) + (under[i] ?? 0) * (1 - (top[3] ?? 1)));
            const out: string[] = [];
            for (const sw of Array.from(document.querySelectorAll<HTMLElement>('button[role=switch][aria-checked=false]'))) {
              if (sw.getBoundingClientRect().width === 0) continue;
              let under = [255, 255, 255, 1];
              const chain: number[][] = [];
              for (let e: Element | null = sw.parentElement; e; e = e.parentElement) {
                const c = rgba(getComputedStyle(e).backgroundColor);
                if ((c[3] ?? 0) > 0) chain.push(c);
                if ((c[3] ?? 0) >= 0.99) break;
              }
              for (const c of chain.reverse()) under = [...mix(c, under), 1];
              const cs = getComputedStyle(sw);
              const edge = mix(rgba(cs.borderTopColor), mix(rgba(cs.backgroundColor), under));
              const fill = mix(rgba(cs.backgroundColor), under);
              const ratio = (a: number[], b: number[]): number => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
              const best = Math.max(ratio(edge, under), ratio(fill, under));
              if (best < 3) out.push(`${sw.getAttribute('aria-label')} ${best.toFixed(2)}`);
            }
            return out.slice(0, 5);
          }, theme);
          for (const x of found) bad.push(`${theme}: ${x}`);
        }
      } finally {
        await context.close();
      }
      assert.deepEqual(bad, []);
    });

    it('U04: a database says its majors need the owner, and its pending major is sent to the agent, on auto-all too', async () => {
      const fresh = await startServer();
      const c = fresh.db.getStack('stack-19')?.containers[0];
      assert.ok(c);
      const pendingUpdate = { serviceName: c.serviceName, containerName: c.name, currentTag: c.currentTag, newTag: '99.0', semverDiff: 'major' as const, watcher: 'wud' as const, detectedAt: new Date().toISOString() };
      fresh.db.updateStack('stack-19', { tier: 'auto-all', pendingUpdate });
      const { page, context } = await openPage(browser, fresh, w);
      try {
        await page.goto(fresh.url);
        await openStack(page, 'stack-19');
        const note = page.getByTestId('database-majors-note');
        await note.waitFor();
        await note.scrollIntoViewIfNeeded();
        await shot(page, 'u04-database-major', w);
        await page.getByRole('button', { name: 'Let the agent do it' }).first().click();
        await page.waitForFunction(() => document.body.innerText.includes('new major version'));
        const jobs = fresh.db.listQueue().filter((q) => q.stackName === 'stack-19');
        assert.deepEqual(jobs.map((q) => q.kind), ['manual-task']);
      } finally {
        await context.close();
        await fresh.close();
      }
    });

    it('0.3.0: each state of an app has its own sentence and one main button; deleting says what stays behind', async () => {
      const fresh = await startServer();
      const name = 'stack-16';
      const c = fresh.db.getStack(name)?.containers[0];
      assert.ok(c);
      const set = (state: string, health: string, exitCode: number | null = null) => fresh.db.sqlite.prepare('UPDATE containers SET state = ?, health = ?, exit_code = ? WHERE stack_name = ?').run(state, health, exitCode, name);
      const at = new Date().toISOString();
      const pendingUpdate = { serviceName: c.serviceName, containerName: c.name, currentTag: '2.1.0', newTag: '2.2.0', semverDiff: 'minor' as const, watcher: 'wud' as const, detectedAt: at };
      const cases: [string, () => unknown, RegExp, string][] = [
        ['healthy', () => set('running', 'healthy'), /^Running well\. Nothing to do\./, 'Back up now'],
        ['update', () => fresh.db.updateStack(name, { tier: 'auto-minor', pendingUpdate }), /An update is ready for .*2\.1\.0 to 2\.2\.0/, 'Update now'],
        ['unhealthy', () => set('running', 'unhealthy'), /fail(s)? (its|their) health check/, 'Restart'],
        ['asleep', () => (fresh.db.updateStack(name, { pendingUpdate: null }), set('exited', 'sleeping', 0)), /^Asleep, to save memory/, 'Wake it up'],
        ['stopped', () => (set('exited', 'none', 0), fresh.db.markOperatorStopped(name, fresh.db.getStack(name)!.containers.map((x) => x.name))), /^You stopped this app/, 'Start'],
        ['hold', () => fresh.db.setStackHold(name, { since: at, reason: 'The old version did not start again.' }), /^On hold/, 'I checked it, start it again'],
      ];
      const { page, context } = await openPage(browser, fresh, w);
      try {
        for (const [state, make, says, button] of cases) {
          make();
          await page.goto('about:blank');
          await page.goto(fresh.url);
          await openStack(page, name);
          const face = page.getByTestId('stack-face');
          assert.equal(await face.getAttribute('data-state'), state);
          assert.match(await face.innerText(), says);
          assert.deepEqual((await face.getByRole('button').allInnerTexts()).map((t) => t.trim()), [button]);
          assert.equal(await sidewaysOverflow(page), 0, state);
          assert.deepEqual((await seriousA11y(page)).map((v) => a11yKey(`face-${state}`, v)), []);
          await shot(page, `p5-face-${state}`, w);
          if (state === 'update') {
            await page.getByTestId('update-options').first().scrollIntoViewIfNeeded();
            await shot(page, 'p5-options', w);
            await page.getByRole('group', { name: 'Updates', exact: true }).scrollIntoViewIfNeeded();
            await page.mouse.move(w.width - 100, 500);
            await page.mouse.wheel(0, 500);
            await page.waitForTimeout(200);
            await shot(page, 'p5-choices', w);
          }
        }
        await page.getByRole('button', { name: 'Delete app...' }).click();
        const dialog = page.getByRole('dialog', { name: /^Delete stack-16/ });
        assert.match(await dialog.getByTestId('stays-behind').innerText(), /settings files[\s\S]*backups/);
        await shot(page, 'p5-delete', w);
      } finally {
        await context.close();
        await fresh.close();
      }
    });

    it('0.3.0: the home page lists what needs you, each with why and a button; pressing it helps or says why not; a quiet home has no list', async () => {
      const fresh = await startServer({
        docker: {
          composeUp: async () => 'started',
          // As the real one: it takes a while (the app is off the list meanwhile), and the reason is the last line.
          composeRestart: async () => {
            await new Promise((ok) => setTimeout(ok, 1500));
            throw new Error('Command failed: docker compose -p stack-16 restart\nenv file /stacks/stack-16/missing.env not found\n');
          },
        },
      });
      const { db } = fresh;
      const at = new Date(Date.now() - 20 * 86_400_000).toISOString();
      for (const q of db.listQueue()) db.updateQueueItem(q.id, { status: 'resolved' });
      for (const x of db.listStacks()) if (x.composeFile) db.updateStack(x.name, { tier: 'auto-minor', pendingUpdates: [] });
      const { page, context } = await openPage(browser, fresh, w);
      const need = (kind: string) => page.locator(`[data-testid="need"][data-kind="${kind}"]`);
      const home = async () => {
        await page.goto('about:blank');
        await page.goto(`${fresh.url}/#/overview`);
        await page.getByRole('heading', { level: 1 }).waitFor();
      };
      const part = (name: string) => db.getStack(name)!.containers[0]!;
      try {
        await home();
        await page.waitForTimeout(400);
        assert.equal(await page.getByTestId('needs-you').count(), 0, `nothing to do shows no list: ${await page.locator('main').innerText().then((t) => t.slice(0, 300))}`);
        await shot(page, 'p6-quiet', w);

        db.sqlite.prepare('UPDATE containers SET health = ? WHERE stack_name = ?').run('unhealthy', 'stack-16');
        db.updateStack('stack-17', { tier: 'unassigned' });
        db.setStackHold('stack-18', { since: at, reason: 'The old version did not start again.' });
        const big = part('stack-24');
        db.updateStack('stack-24', { tier: 'auto-minor', tags: ['protected'], pendingUpdate: { serviceName: big.serviceName, containerName: big.name, currentTag: '2.0', newTag: '3.0', semverDiff: 'major', watcher: 'wud', detectedAt: at } });
        for (let i = 0; i < 9; i++) db.addBackup({ id: `old-${i}`, stackName: 'stack-22', driver: 'volume-tar', backend: 'zstd', fromTag: '1', location: `/backups/old-${i}`, sizeBytes: 1000, createdAt: at, verified: true });
        db.updateSettings({ genericWebhookUrl: 'http://127.0.0.1:9/none' });
        db.updateSettings({ genericWebhookStatus: { ok: false, at, message: 'connection refused' } });
        const job = db.enqueue({ stackName: 'stack-23', containerName: null, kind: 'manual-task', summary: 'The app does not start', payload: {}, actor: 'admin' });
        assert.ok(job);
        db.updateQueueItem(job.id, { status: 'escalated', lastError: 'The agent found no fix' });
        await home();
        await page.getByTestId('needs-you').waitFor();
        await shot(page, 'p6-needs-you', w);
        assert.equal(await sidewaysOverflow(page), 0);
        assert.deepEqual((await seriousA11y(page)).map((v) => a11yKey('needs-you', v)), []);
        const text = async (kind: string) => (await need(kind).allInnerTexts()).join('\n');
        assert.match(await text('app'), /stack-16: The app runs, but fails its health check[\s\S]*Restart/);
        assert.match(await text('app'), /stack-18: On hold[\s\S]*did not start again[\s\S]*start it again/);
        assert.match(await text('level'), /stack-17 is new[\s\S]*Use the suggestion/);
        assert.match(await text('update'), /2\.0 to 3\.0 waits for you[\s\S]*protected[\s\S]*Open it/);
        assert.match(await text('backups'), /stack-22: Old backups are not being removed: \d+ are kept[\s\S]*Open its backups/);
        assert.match(await text('alerts'), /Alerts are not reaching the generic webhook[\s\S]*Send a test/);
        assert.match(await page.getByTestId('escalated-item').innerText(), /found no fix[\s\S]*Retry[\s\S]*Dismiss/);

        // A test that fails again says why, on its line.
        await need('alerts').getByRole('button').click();
        await need('alerts').getByText(/Still failing: .*\. Check the address/).waitFor({ timeout: 15_000 });
        assert.doesNotMatch(await text('alerts'), /Request failed/, 'the real reason, not a number');
        // The fixes: each line goes away.
        await need('app').filter({ hasText: 'stack-16' }).getByRole('button').click();
        await page.waitForTimeout(1000);
        assert.match(await need('app').filter({ hasText: 'stack-16' }).innerText(), /Working/, 'the line stays while Docker works');
        await need('app').filter({ hasText: 'stack-16' }).getByRole('alert').getByText('That did not work: env file /stacks/stack-16/missing.env not found').waitFor({ timeout: 15_000 });
        await page.waitForTimeout(1000);
        assert.equal(await need('app').filter({ hasText: 'stack-16' }).getByRole('alert').count(), 1, 'the reason stays');
        await shot(page, 'p6-says-why', w);
        db.sqlite.prepare("UPDATE containers SET state = 'exited', health = 'none', exit_code = 1 WHERE stack_name = ?").run('stack-16');
        await home();
        await need('app').filter({ hasText: 'The app stopped, and nobody asked for it.' }).getByRole('button', { name: /^Start/ }).click();
        await need('app').filter({ hasText: 'stack-16' }).waitFor({ state: 'detached', timeout: 15_000 });
        await need('app').filter({ hasText: 'stack-18' }).getByRole('button').click();
        await page.getByRole('dialog', { name: 'Start stack-18 again?' }).getByRole('button', { name: 'Start it again' }).click();
        await need('app').filter({ hasText: 'stack-18' }).waitFor({ state: 'detached', timeout: 15_000 });
        assert.equal(db.getStack('stack-18')?.hold ?? null, null);
        await need('level').getByRole('button').click();
        await need('level').waitFor({ state: 'detached', timeout: 15_000 });
        assert.equal(db.getStack('stack-17')?.tier, 'agent-only', 'it has a database');
        await page.getByTestId('escalated-item').getByRole('button', { name: 'Dismiss' }).click();
        await page.getByTestId('escalated-item').waitFor({ state: 'detached' });
        // The rest opens the exact place.
        await need('update').getByRole('button').click();
        await page.getByRole('dialog', { name: 'stack-24', exact: true }).waitFor();
      } finally {
        await context.close();
        await fresh.close();
      }
    });

    it('0.3.0: the colours follow the theme, whatever the computer is set to', async () => {
      const { page, context } = await openPage(browser, s, w);
      try {
        await page.goto(s.url);
        await openStack(page, 'stack-16');
        await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; }' });
        const read = async (theme: string) => {
          await page.evaluate((t) => {
            document.documentElement.setAttribute('data-theme', t);
            document.documentElement.classList.toggle('dark', t !== 'daylight');
          }, theme);
          await page.waitForTimeout(250);
          return page.evaluate(() => [...document.querySelectorAll('button, [data-slot="badge"], input')].map((el) => { const x = getComputedStyle(el); return `${x.backgroundColor} ${x.borderColor} ${x.color}`; }));
        };
        for (const theme of ['sisyphus', 'obsidian', 'duskwood', 'midnight', 'forest', 'daylight']) {
          await page.emulateMedia({ colorScheme: 'light' });
          const light = await read(theme);
          await page.emulateMedia({ colorScheme: 'dark' });
          assert.deepEqual(await read(theme), light, theme);
          if (w.width === 1440) await shot(page, `p5-theme-${theme}`, w);
        }
      } finally {
        await context.close();
      }
    });

    it('p17 carry (a): a loose container on hold is counted as an issue, the same place its badge puts it', async () => {
      const fresh = await startServer();
      fresh.db.setStackHold('loose-1', { reason: 'restore failed', since: new Date().toISOString() });
      const { page, context } = await openPage(browser, fresh, w);
      try {
        await page.goto(fresh.url);
        await page.getByRole('button', { name: 'Stacks', exact: true }).click();
        const count = async (label: string) => Number(/\((\d+)\)/.exec(await page.getByRole('button', { name: new RegExp(`^${label} \\(\\d+\\)$`) }).innerText())?.[1]);
        await openTools(page);
        assert.equal(await count('loose'), 1, 'only loose-2 is loose now');
        await page.getByPlaceholder(/Filter stacks/).fill('loose-1');
        const row = page.getByRole('row').filter({ hasText: 'loose-1' });
        await row.waitFor();
        assert.match(await row.innerText(), /on hold/);
        await page.getByPlaceholder(/Filter stacks/).fill('');
        await page.getByRole('button', { name: /^issue \(\d+\)$/ }).click();
        await page.getByRole('row').filter({ hasText: 'loose-1' }).waitFor({ timeout: 4000 });
      } finally {
        await context.close();
        await fresh.close();
      }
    });
  });
}

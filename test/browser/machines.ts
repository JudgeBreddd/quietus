// 0.4.0: the screens of more than one machine, over the real link. Imported by ui.test.ts, the one file the browser level runs.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Browser, Page } from 'playwright-core';
import { joinTo, launch, openPage, seriousA11y, type SeedApp, type Seeded, shot, sidewaysOverflow, startServer, WIDTHS } from './harness.js';

const MAIN_APPS: SeedApp[] = [
  { name: 'shop', image: 'nginx:1.27.3' },
  { name: 'photos', image: 'photos:2.4.0', update: { newTag: '2.4.1', semverDiff: 'patch' } },
  { name: 'wiki', image: 'wiki:3.1' },
];
const ATTIC_APPS: SeedApp[] = [
  { name: 'shop', image: 'nginx:1.27.3', update: { newTag: '2.0.0', semverDiff: 'major' } },
  { name: 'printer', image: 'cups:2.4' },
  { name: 'radio', image: 'radio:0.9', state: 'exited' },
];
const quiet = { composeRestart: async () => 'done' };
const restarts = (s: Seeded) => s.docker.calls.filter((c) => c.method === 'composeRestart').length;

for (const w of WIDTHS) {
  describe(`machines at ${w.width}px`, () => {
    let browser: Browser;
    let main: Seeded;
    let attic: Seeded;
    let shed: Seeded;
    let there: Awaited<ReturnType<typeof joinTo>>;
    let watched: Awaited<ReturnType<typeof joinTo>>;
    before(async () => {
      browser = await launch();
      [main, attic, shed] = await Promise.all([
        startServer({ apps: MAIN_APPS, docker: quiet }),
        startServer({ helper: true, apps: ATTIC_APPS, docker: quiet }),
        startServer({ helper: true, apps: [{ name: 'camera', image: 'camera:5' }], docker: quiet }),
      ]);
      there = await joinTo(main, attic, 'attic');
      watched = await joinTo(main, shed, 'shed', 'watch');
    });
    after(async () => {
      there?.leave();
      watched?.leave();
      await browser?.close();
      await Promise.all([main, attic, shed].map((s) => s?.close()));
    });
    const row = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
    const good = async (page: Page, where: string) => {
      assert.ok((await sidewaysOverflow(page)) <= 0, `${where} scrolls sideways`);
      assert.deepEqual(await seriousA11y(page), [], where);
    };
    /** The same picture in the light and the dark theme. */
    const both = async (page: Page, label: string) => {
      for (const theme of ['daylight', 'sisyphus'] as const) {
        main.db.updateSettings({ theme });
        await page.reload();
        await page.waitForFunction((t) => document.documentElement.dataset.theme === t, theme);
        await page.waitForTimeout(700);
        await shot(page, `${label}-${theme === 'daylight' ? 'light' : 'dark'}`, w);
        await good(page, `${label} ${theme}`);
      }
    };

    it('the first page is every machine, and its apps with their machine', async () => {
      const { page, context, errors } = await openPage(browser, main, w);
      try {
        await page.goto(main.url);
        await row(page, 'shop on attic').waitFor();
        assert.match(page.url(), /#\/machines$/);
        assert.equal(await page.getByTestId('app-row').count(), 7);
        assert.match((await page.getByTestId('machine-card').nth(1).textContent()) ?? '', /attic.*3 apps · 1 needs a look · 1 app has an update/);
        await both(page, 'all-machines');
        await page.getByLabel('Find an app or a machine').fill('attic');
        assert.equal(await page.getByTestId('app-row').count(), 3);
        await page.getByRole('button', { name: 'Only what needs a look' }).click();
        assert.equal(await page.getByTestId('app-row').count(), 1);
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    });

    it('the same app on two machines: what is pressed happens on the machine on screen', async () => {
      const { page, context, errors } = await openPage(browser, main, w);
      try {
        await page.goto(main.url);
        await row(page, 'shop on attic').click();
        await page.getByRole('heading', { name: 'shop on attic' }).waitFor();
        await page.getByTestId('more-actions').getByText('More actions', { exact: true }).click();
        const before = [restarts(main), restarts(attic)];
        await page.getByRole('button', { name: 'Restart', exact: true }).first().click();
        await page.getByText('Restarted shop').first().waitFor();
        assert.deepEqual([restarts(main) - before[0]!, restarts(attic) - before[1]!], [0, 1]);
        await page.locator('[data-choice="pinned"]').click();
        await page.waitForFunction(() => document.body.textContent?.includes('Saved as pinned'));
        assert.deepEqual([main.db.getStack('shop')?.tier, attic.db.getStack('shop')?.tier], ['auto-minor', 'pinned']);
        attic.db.updateStack('shop', { tier: 'auto-minor' });
        await both(page, 'machine-stack');

        await page.goto(`${main.url}/#/stacks/shop`);
        await page.getByRole('heading', { name: 'shop', exact: true }).waitFor();
        await page.getByTestId('more-actions').getByText('More actions', { exact: true }).click();
        await page.getByRole('button', { name: 'Restart', exact: true }).first().click();
        await page.getByText('Restarted shop').first().waitFor();
        assert.deepEqual([restarts(main) - before[0]!, restarts(attic) - before[1]!], [1, 1]);
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    });

    it('the picker opens the pages of one machine; what does not work over the link is not shown', async () => {
      const { page, context, errors } = await openPage(browser, main, w);
      try {
        await page.goto(main.url);
        const picker = page.getByLabel('Machine', { exact: true });
        await picker.selectOption({ label: 'attic' });
        await page.getByTestId('needs-you').waitFor();
        await both(page, 'machine-overview');
        assert.equal(await page.getByRole('button', { name: 'Agents & API' }).count(), 0);
        await page.getByRole('button', { name: 'Settings', exact: true }).click();
        await page.getByText('How Quietus works on attic.').waitFor();
        for (const no of ['Pluggable Watcher (Detect-Only)', 'External Operator API (/api/v1/*)', 'Theme (Obsidian + DUWOP Pack)', 'Trusted Proxy Header']) assert.equal(await page.getByText(no).count(), 0, no);
        await both(page, 'machine-settings');
        const keep = page.getByLabel('Keep last N backups');
        await keep.fill('7');
        await keep.blur();
        await page.getByText('Saved', { exact: true }).waitFor();
        assert.deepEqual([main.db.getSettings().defaultRetentionCount === 7, attic.db.getSettings().defaultRetentionCount], [false, 7]);
        await picker.selectOption('main');
        await page.getByText('Pluggable Watcher (Detect-Only)').waitFor();
        assert.equal(await page.getByTestId('machine-banner').count(), 0);
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    });

    it('a machine set to "Only watch" says what is missing, and nothing happens there', async () => {
      const { page, context } = await openPage(browser, main, w);
      try {
        await page.goto(`${main.url}/#/m/${watched.id}/stacks/camera`);
        await page.getByRole('heading', { name: 'camera on shed' }).waitFor();
        await page.getByTestId('more-actions').getByText('More actions', { exact: true }).click();
        await page.getByRole('button', { name: 'Restart', exact: true }).first().click();
        await page.getByText('This needs "Everyday work"').first().waitFor();
        assert.equal(restarts(shed), 0);
        await shot(page, 'machine-watch-only', w);
      } finally {
        await context.close();
      }
    });

    it('a machine that goes off says so, shows what was last known, and comes back by itself', async () => {
      const { page, context, errors } = await openPage(browser, main, w);
      try {
        await page.goto(`${main.url}/#/m/${there.id}/overview`);
        await page.getByTestId('needs-you').waitFor();
        there.leave();
        await page.getByText('Nothing you press here can reach it now.').waitFor();
        await page.reload();
        await page.getByTestId('machine-away').waitFor();
        assert.equal(await page.getByTestId('app-row').count(), 3);
        await both(page, 'machine-off');
        await page.getByLabel('Machine', { exact: true }).selectOption('all');
        await page.getByText('What you see is from').waitFor();
        await both(page, 'all-machines-one-off');
        await page.goto(`${main.url}/#/m/${there.id}/overview`);
        await page.getByTestId('machine-away').waitFor();
        await there.back();
        await page.getByTestId('needs-you').waitFor();
        assert.equal(await page.getByTestId('machine-away').count(), 0);
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    });

    it('a machine removed while its page is open: nothing of it stays to be pressed, or a press would reach this Quietus', async () => {
      const spare = await startServer({ helper: true, apps: [{ name: 'shop', image: 'nginx:1.27.3' }], docker: quiet });
      const joined = await joinTo(main, spare, 'spare');
      const { page, context, errors } = await openPage(browser, main, w);
      try {
        await page.goto(`${main.url}/#/m/${joined.id}/stacks/shop`);
        await page.getByRole('heading', { name: 'shop on spare' }).waitFor();
        main.link.remove(joined.id);
        await page.waitForFunction((id) => !document.querySelector(`option[value="${id}"]`) || document.body.textContent?.includes('Unknown machine'), joined.id);
        await page.getByText('This machine is not in the list any more.').waitFor({ timeout: 5_000 });
        assert.equal(await page.getByRole('heading', { name: /^shop/ }).count(), 0);
        assert.deepEqual(errors, []);
      } finally {
        joined.leave();
        await context.close();
        await spare.close();
      }
    });

    it('a link to a machine that was removed says so', async () => {
      const { page, context } = await openPage(browser, main, w);
      try {
        await page.goto(`${main.url}/#/m/${'0'.repeat(32)}/stacks/shop`);
        await page.getByText('This machine is not in the list any more.').waitFor();
        await page.getByRole('button', { name: 'All machines' }).click();
        await row(page, 'shop on attic').waitFor();
      } finally {
        await context.close();
      }
    });
  });
}

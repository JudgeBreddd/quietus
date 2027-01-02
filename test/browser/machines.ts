// 0.4.0: the screens of more than one machine, over the real link. Imported by ui.test.ts, the one file the browser level runs.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Browser, Page } from 'playwright-core';
import { RemovalUnsureError } from '../../src/server/docker.js';
import { joinKey, LinkHelper } from '../../src/server/link/helper.js';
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
const PLACE = { container: 'quietus', dataFolder: '/srv/quietus/data' };
const quiet = { composeRestart: async () => 'done', ownPlace: async () => PLACE };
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
    /** The same picture in the light and the dark theme. `open`: how to get back to it after the page is loaded again. */
    const both = async (page: Page, label: string, open?: () => Promise<void>) => {
      for (const theme of ['daylight', 'sisyphus'] as const) {
        main.db.updateSettings({ theme });
        await page.reload();
        await page.waitForFunction((t) => document.documentElement.dataset.theme === t, theme);
        await open?.();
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
        await page.getByTestId('app-row').first().waitFor(); // its saved list is a call of its own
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

    it('adds a machine: a name, one command to paste, and it shows by itself', async () => {
      const garden = await startServer({ helper: true, apps: [{ name: 'weather', image: 'weather:1.2' }], docker: quiet });
      let end: LinkHelper | undefined;
      const { page, context, errors } = await openPage(browser, main, w);
      try {
        await page.goto(`${main.url}/#/machines`);
        await row(page, 'shop on attic').waitFor();
        const form = async () => {
          await page.getByRole('button', { name: 'Add machine' }).click();
          await page.getByLabel('Name', { exact: true }).fill('garden');
        };
        await both(page, 'add-machine', form);
        // Everything but the name was filled in.
        await page.getByRole('button', { name: 'Make the command' }).click();
        const command = (await page.getByTestId('command').textContent()) ?? '';
        assert.match(command, /^docker run -d --name quietus .*-v \/opt\/stacks:\/opt\/stacks/s);
        const key = /QUIETUS_JOIN=(\S+)/.exec(command)?.[1] ?? '';
        const parsed = joinKey({ QUIETUS_JOIN: key }, garden.dir);
        assert.ok(parsed);
        const madeUp = () => page.getByTestId('command').evaluateAll((all) => all.forEach((e) => (e.textContent = (e.textContent ?? '').replace(/QUIETUS_JOIN=\S+/, `QUIETUS_JOIN=${'made-up-key-'.repeat(20)}`))));
        await madeUp();
        for (const theme of ['daylight', 'sisyphus']) {
          await page.evaluate((t) => (document.documentElement.setAttribute('data-theme', t), document.documentElement.classList.toggle('dark', t !== 'daylight')), theme);
          await page.waitForTimeout(400);
          await shot(page, `add-machine-command-${theme === 'daylight' ? 'light' : 'dark'}`, w);
          await good(page, `the command ${theme}`);
        }
        end = new LinkHelper({ key: parsed, dataDir: garden.dir, version: '0.4.0', fetch: garden.fetch, changed: garden.changed });
        void end.dial();
        await page.getByTestId('joined').waitFor();
        await page.getByRole('button', { name: 'Close', exact: true }).last().click();
        await row(page, 'weather on garden').waitFor();
        assert.ok(!(await page.content()).includes(key), 'the key is gone with its box');
        await page.getByRole('button', { name: 'Add machine' }).click();
        await page.getByLabel('Name', { exact: true }).fill('GARDEN');
        await page.getByRole('button', { name: 'Make the command' }).click();
        await page.getByText('Another machine has this name.').waitFor();
        assert.deepEqual(errors, []);
      } finally {
        end?.close();
        for (const m of main.link.list()) if (m.name === 'garden') main.link.remove(m.id);
        await context.close();
        await garden.close();
      }
    });

    it('the first machine is added from Settings; until then there is no list and no picker', async () => {
      const lone = await startServer({ apps: MAIN_APPS, docker: quiet });
      const { page, context, errors } = await openPage(browser, lone, w);
      try {
        await page.goto(`${lone.url}/#/settings`);
        const card = page.getByTestId('settings-machines');
        await card.scrollIntoViewIfNeeded();
        assert.equal(await page.getByLabel('Machine', { exact: true }).count(), 0);
        await shot(page, 'settings-other-machines', w);
        await card.getByRole('button', { name: 'Add machine' }).click();
        await page.getByLabel('Name', { exact: true }).fill('attic');
        // This page was opened as 127.0.0.1, which is no address for another machine.
        assert.equal(await page.getByLabel('Address of this Quietus').inputValue(), '');
        assert.equal(await page.getByRole('button', { name: 'Make the command' }).isDisabled(), true);
        await page.getByLabel('Address of this Quietus').fill('http://x/');
        await page.getByRole('button', { name: 'Make the command' }).click();
        await page.getByText('Write each address as a name or number').waitFor();
        await page.getByLabel('Address of this Quietus').fill('192.168.1.10:8088, quietus.tailnet.example:8088');
        await page.getByRole('button', { name: 'Make the command' }).click();
        await page.getByTestId('command').waitFor();
        assert.deepEqual(lone.link.store.addresses(), ['192.168.1.10:8088', 'quietus.tailnet.example:8088']);
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
        await lone.close();
      }
    });

    it('changes the name, the level and the key of a machine', async () => {
      const spare = await startServer({ helper: true, apps: [{ name: 'radio', image: 'radio:1' }], docker: quiet });
      const joined = await joinTo(main, spare, 'cellar');
      const { page, context, errors } = await openPage(browser, main, w);
      try {
        await page.goto(`${main.url}/#/machines`);
        await both(page, 'manage-machine', () => page.getByRole('button', { name: 'Manage cellar' }).click());
        await page.getByLabel('Name', { exact: true }).fill('basement');
        await page.getByLabel('What this Quietus may do there').selectOption('watch');
        await page.getByRole('button', { name: 'Save', exact: true }).click();
        await page.getByText('Saved.').waitFor();
        const now = main.link.store.get(joined.id);
        assert.deepEqual([now?.name, now?.level], ['basement', 'watch']);
        await page.getByRole('button', { name: 'New key' }).click();
        await page.getByRole('button', { name: 'Make a new key' }).click();
        await page.getByText('End the connection of basement?').waitFor();
        await page.getByRole('button', { name: 'Make a new key' }).last().click();
        await page.getByText('If a helper is still there, remove it first.').waitFor();
        assert.equal(await page.getByTestId('command').first().textContent(), 'docker stop quietus && docker rm quietus');
        assert.equal(main.link.list().find((m) => m.id === joined.id)?.state, 'waiting');
        assert.deepEqual(errors, []);
      } finally {
        joined.leave();
        main.link.remove(joined.id);
        await context.close();
        await spare.close();
      }
    });

    it('removes a machine: a failure says so and gives the command, a success says what stays', async () => {
      let start = async (): Promise<typeof PLACE> => {
        throw new Error('no such image');
      };
      const spare = await startServer({ helper: true, apps: [{ name: 'radio', image: 'radio:1' }], docker: { ...quiet, startOwnRemoval: () => start() } });
      const joined = await joinTo(main, spare, 'cellar');
      const { page, context, errors } = await openPage(browser, main, w);
      const ask = async () => {
        await page.getByRole('button', { name: 'Manage cellar' }).click();
        await page.getByRole('button', { name: 'Remove this machine' }).click();
        await page.getByText('/srv/quietus/data').waitFor();
      };
      try {
        await page.goto(`${main.url}/#/machines`);
        await both(page, 'remove-machine', ask);
        await page.getByRole('button', { name: 'Remove machine', exact: true }).click();
        await page.getByText('could not start its removal: no such image').waitFor();
        assert.equal(await page.getByTestId('command').textContent(), 'docker stop quietus && docker rm quietus');
        assert.ok(main.link.store.get(joined.id));
        await both(page, 'remove-machine-failed', async () => {
          await ask();
          await page.getByRole('button', { name: 'Remove machine', exact: true }).click();
          await page.getByText('could not start its removal').waitFor();
        });
        start = async () => (setTimeout(joined.leave, 200), PLACE);
        await page.getByRole('button', { name: 'Try again' }).click();
        // Its link ends before the answer comes: what is under way stays on screen, and never the opposite.
        for (let i = 0; main.link.list().find((m) => m.id === joined.id)?.state !== 'off'; i++) {
          assert.ok(i < 100, 'its link never ended');
          await page.waitForTimeout(50);
        }
        await page.waitForTimeout(1_000);
        await page.getByRole('button', { name: 'Removing…' }).waitFor();
        await page.getByText('This takes up to about 20 seconds').waitFor();
        await page.getByText('Quietus removes its own container on cellar, and nothing else.').waitFor();
        assert.equal(await page.getByText('its helper stays there').count(), 0);
        for (const theme of ['daylight', 'sisyphus']) {
          await page.evaluate((t) => (document.documentElement.setAttribute('data-theme', t), document.documentElement.classList.toggle('dark', t !== 'daylight')), theme);
          await page.waitForTimeout(400);
          await shot(page, `remove-machine-busy-${theme === 'daylight' ? 'light' : 'dark'}`, w);
          await good(page, `removing ${theme}`);
        }
        await page.getByText('cellar is removed, and its helper is gone.').waitFor();
        await page.getByText('Its data folder and backups stay on cellar').waitFor();
        await shot(page, 'remove-machine-done', w);
        assert.equal(main.link.store.get(joined.id), undefined);
        assert.deepEqual(errors, []);
      } finally {
        joined.leave();
        main.link.remove(joined.id);
        await context.close();
        await spare.close();
      }
    });

    it('a removal whose end is not known: the screen says so, and never that the helper stays', async () => {
      const unsure = async (): Promise<typeof PLACE> => {
        throw new RemovalUnsureError('Docker did not answer in time');
      };
      let start = unsure;
      const spare = await startServer({ helper: true, apps: [{ name: 'radio', image: 'radio:1' }], docker: { ...quiet, startOwnRemoval: () => start() } });
      const joined = await joinTo(main, spare, 'cellar');
      const { page, context, errors } = await openPage(browser, main, w);
      const wrong = async () => assert.equal(await page.getByText(/helper stays there|helper is still there/).count(), 0);
      try {
        await page.goto(`${main.url}/#/machines`);
        await page.getByRole('button', { name: 'Manage cellar' }).click();
        await page.getByRole('button', { name: 'Remove this machine' }).click();
        await page.getByRole('button', { name: 'Remove machine', exact: true }).click();
        const maybe = page.getByText('Its helper may be gone already. If it is still there, this command removes it.');
        await page.getByText('The helper may still go: Docker did not answer in time.').waitFor();
        await maybe.waitFor();
        // A minute and a half later it is still there, and the next time it says no: then it is not gone.
        spare.locks.pause(0);
        start = async () => {
          throw new Error('no such image');
        };
        await page.getByRole('button', { name: 'Try again' }).click();
        await page.getByText('could not start its removal: no such image').waitFor();
        assert.equal(await maybe.count(), 0);
        start = unsure;
        await page.getByRole('button', { name: 'Try again' }).click();
        await page.getByText('The helper may still go: Docker did not answer in time.').waitFor();
        joined.leave();
        await page.getByText('Its helper may be gone already. If it is still there, this command removes it.').waitFor();
        await wrong();
        for (const theme of ['daylight', 'sisyphus']) {
          await page.evaluate((t) => (document.documentElement.setAttribute('data-theme', t), document.documentElement.classList.toggle('dark', t !== 'daylight')), theme);
          await page.waitForTimeout(400);
          await shot(page, `remove-machine-unsure-${theme === 'daylight' ? 'light' : 'dark'}`, w);
          await good(page, `unsure ${theme}`);
        }
        await page.getByRole('button', { name: 'Only take it off the list' }).click();
        await page.getByText('cellar is off the list.').waitFor();
        await page.getByText('Its helper may be gone already. If it is still there, this command removes it.').waitFor();
        await wrong();
        assert.equal(await page.getByTestId('command').textContent(), 'docker stop quietus && docker rm quietus');
        await shot(page, 'remove-machine-unsure-off-the-list', w);
        assert.deepEqual(errors, []);
      } finally {
        joined.leave();
        main.link.remove(joined.id);
        await context.close();
        await spare.close();
      }
    });

    it('a machine that is off only leaves the list, and the screen gives the command', async () => {
      const spare = await startServer({ helper: true, apps: [{ name: 'radio', image: 'radio:1' }], docker: quiet });
      const joined = await joinTo(main, spare, 'cellar');
      const { page, context, errors } = await openPage(browser, main, w);
      try {
        joined.leave();
        await page.goto(`${main.url}/#/machines`);
        await page.getByText('Last seen').first().waitFor();
        await both(page, 'remove-machine-off', async () => {
          await page.getByRole('button', { name: 'Manage cellar' }).click();
          await page.getByRole('button', { name: 'Remove this machine' }).click();
        });
        assert.equal(await page.getByRole('button', { name: 'Remove machine', exact: true }).count(), 0);
        await page.getByRole('button', { name: 'Only take it off the list' }).click();
        await page.getByText('cellar is off the list.').waitFor();
        assert.equal(await page.getByTestId('command').textContent(), 'docker stop quietus && docker rm quietus');
        assert.equal(main.link.store.get(joined.id), undefined);
        assert.ok(!spare.docker.called().includes('startOwnRemoval'));
        assert.deepEqual(errors, []);
      } finally {
        main.link.remove(joined.id);
        await context.close();
        await spare.close();
      }
    });

    it('a page that has not heard its machine was removed acts on no other, also not on a new one of that name', async () => {
      const apps = [{ name: 'shop', image: 'nginx:1.27.3' }];
      const [first, second] = await Promise.all([startServer({ helper: true, apps, docker: quiet }), startServer({ helper: true, apps, docker: quiet })]);
      const old = await joinTo(main, first, 'twin');
      const { page, context } = await openPage(browser, main, w);
      let fresh: Awaited<ReturnType<typeof joinTo>> | undefined;
      try {
        await page.goto(`${main.url}/#/m/${old.id}/stacks/shop`);
        await page.getByRole('heading', { name: 'shop on twin' }).waitFor();
        await page.getByTestId('more-actions').getByText('More actions', { exact: true }).click();
        // From here on the page hears nothing of the list: the worst case of a tab that slept.
        await page.route('**/api/machines', (r) => r.abort());
        main.link.remove(old.id);
        fresh = await joinTo(main, second, 'twin');
        const before = [main, first, second].map(restarts);
        await page.getByRole('button', { name: 'Restart', exact: true }).first().click();
        await page.getByText('machine-not-found').first().waitFor();
        assert.deepEqual([main, first, second].map(restarts), before);
        await page.unroute('**/api/machines');
        await page.reload();
        await page.getByText('This machine is not in the list any more.').waitFor();
      } finally {
        old.leave();
        fresh?.leave();
        if (fresh) main.link.remove(fresh.id);
        await context.close();
        await Promise.all([first.close(), second.close()]);
      }
    });

    it('offers no agent on another machine, where none runs, and installs the update itself', async () => {
      const { page, context, errors } = await openPage(browser, main, w);
      const offers = ['Let the agent do it', 'Ask the agent', 'Ask AI first'];
      const open = async (at: string) => {
        await page.goto(at);
        await page.getByTestId('more-actions').getByText('More actions', { exact: true }).click();
        for (const d of await page.getByTestId('update-options').all()) await d.locator('summary').click();
      };
      try {
        await open(`${main.url}/#/m/${there.id}/stacks/shop`);
        await page.getByText('Agents do not run on this machine yet.').first().waitFor();
        for (const o of offers) assert.equal(await page.getByRole('button', { name: o }).count(), 0, o);
        assert.match((await page.getByTestId('main-action').textContent()) ?? '', /Update now/);
        await page.getByTestId('main-action').click();
        await page.getByText('Update shop to 2.0.0 now?').waitFor();
        await page.getByRole('button', { name: 'Cancel' }).click();
        assert.equal(attic.db.listQueue(10).length, 0);
        await page.goto(`${main.url}/#/m/${there.id}/queue`);
        await page.getByText('A job for one waits here').waitFor();
        // Nor is there a setting for one: no level, no briefing, no image to get.
        await page.goto(`${main.url}/#/m/${there.id}/stacks/shop`);
        const levels = page.getByRole('group', { name: 'Updates', exact: true });
        await levels.getByText('The big ones wait for you.').waitFor();
        assert.equal(await levels.getByText('agent-only').count(), 0);
        await page.goto(`${main.url}/#/m/${there.id}/settings`);
        await page.locator('[data-check="backups"]').waitFor();
        assert.equal(await page.locator('[data-check="agent-image"]').count(), 0);
        assert.equal(await page.getByText('Brief me before big updates').count(), 0);
        // This Quietus offers them as before.
        await open(`${main.url}/#/stacks/photos`);
        await page.getByRole('button', { name: 'Ask the agent' }).waitFor();
        await page.getByRole('button', { name: 'Ask AI first' }).waitFor();
        await page.getByRole('group', { name: 'Updates', exact: true }).getByText('agent-only').waitFor();
        await page.goto(`${main.url}/#/settings`);
        await page.locator('[data-check="agent-image"]').waitFor();
        await page.getByText('Brief me before big updates').waitFor();
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    });

    it('an import into another machine leaves the agents out, and says so', async () => {
      const { page, context, errors } = await openPage(browser, main, w);
      try {
        await page.goto(`${main.url}/#/m/${there.id}/settings`);
        const doc = { settings: { briefBigUpdates: true, agentOnFailedUpdate: true, maxBatchSize: 7, futureKnob: 1 } };
        await page.getByLabel('Config file to import').setInputFiles({ name: 'main.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(doc)) });
        await page.getByText('Left out, agents do not run on this machine yet: Send an agent after a failed update, Brief me before big updates.').waitFor();
        await page.getByText('Left out, this version does not know them: futureKnob.').waitFor();
        for (const theme of ['daylight', 'sisyphus']) {
          await page.evaluate((t) => (document.documentElement.setAttribute('data-theme', t), document.documentElement.classList.toggle('dark', t !== 'daylight')), theme);
          await page.waitForTimeout(400);
          await shot(page, `machine-import-${theme === 'daylight' ? 'light' : 'dark'}`, w);
          await good(page, `import ${theme}`);
        }
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    });

    it('a secret address or token another machine keeps to itself can be taken away', async () => {
      const url = 'https://ntfy.example.invalid/made-up';
      for (const s of [main, attic]) s.db.updateSettings({ ntfyUrl: url, ntfyToken: 'made-up-token' });
      const { page, context, errors } = await openPage(browser, main, w);
      try {
        await page.goto(`${main.url}/#/m/${there.id}/settings`);
        const box = page.getByTestId('alert-ntfy');
        await box.scrollIntoViewIfNeeded();
        await box.getByPlaceholder('Set. Not shown here.').first().waitFor();
        await shot(page, 'machine-alerts', w);
        await box.getByRole('button', { name: 'Remove ntfy token' }).click();
        await page.getByRole('button', { name: 'Remove', exact: true }).last().click();
        await box.getByText('Saved').waitFor();
        assert.deepEqual([attic.db.getSettings().ntfyToken, attic.db.getSettings().ntfyUrl], ['', url]);
        await box.getByRole('button', { name: 'Remove ntfy topic URL' }).click();
        await page.getByRole('button', { name: 'Remove', exact: true }).last().click();
        await box.getByText('Off', { exact: true }).waitFor();
        assert.equal(attic.db.getSettings().ntfyUrl, '');
        assert.deepEqual([main.db.getSettings().ntfyUrl, main.db.getSettings().ntfyToken], [url, 'made-up-token']);
        await page.goto(`${main.url}/#/settings`);
        await page.getByTestId('alert-ntfy').waitFor();
        assert.equal(await page.getByTestId('alert-ntfy').getByRole('button', { name: /^Remove/ }).count(), 0);
        assert.deepEqual(errors, []);
      } finally {
        for (const s of [main, attic]) s.db.updateSettings({ ntfyUrl: '', ntfyToken: '' });
        await context.close();
      }
    });

    it('five tabs on the page of another machine all load and work', async () => {
      const { page, context } = await openPage(browser, main, w);
      try {
        for (let n = 1; n <= 5; n++) {
          const tab = n === 1 ? page : await context.newPage();
          await tab.goto(`${main.url}/#/m/${there.id}/stacks/shop`, { timeout: 8_000 });
          await tab.getByRole('heading', { name: 'shop on attic' }).waitFor({ timeout: 8_000 }).catch(() => assert.fail(`tab ${n} never loaded`));
          const before = restarts(attic);
          await tab.getByTestId('more-actions').getByText('More actions', { exact: true }).click();
          await tab.getByRole('button', { name: 'Restart', exact: true }).first().click();
          await tab.getByText('Restarted shop').first().waitFor({ timeout: 8_000 }).catch(() => assert.fail(`a press in tab ${n} never ended`));
          assert.equal(restarts(attic) - before, 1);
        }
      } finally {
        await context.close();
      }
    });
  });
}

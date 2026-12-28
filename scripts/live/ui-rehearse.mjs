// Browser half of check-rehearse-ui.sh (T04 method: playwright-core, the Chromium already in the Playwright cache,
// never a download). Logs in with the check's own session cookie, opens the stack's pending update row, clicks
// Rehearse, waits for the badge, opens the report drawer, and screenshots both at 1440 and 390 px.
// Env: QT_BASE, QT_COOKIES (curl cookie jar), STACK, OUT (screenshot dir), QT_PLAYWRIGHT (playwright-core path,
// default the package from this repo's node_modules), PLAYWRIGHT_BROWSERS_PATH (default ~/.cache/ms-playwright).
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { cachedChromium } from '../chromium-path.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.QT_PLAYWRIGHT || 'playwright-core');
const { QT_BASE: base, QT_COOKIES: jar, STACK: stack, OUT: out } = process.env;
if (!base || !jar || !stack || !out) throw new Error('QT_BASE, QT_COOKIES, STACK and OUT are required');

let failed = 0;
const check = (ok, name, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`);
  if (!ok) failed++;
};

// curl's Netscape jar: domain, flag, path, secure, expiry, name, value (HttpOnly lines carry a #HttpOnly_ prefix).
const cookies = fs
  .readFileSync(jar, 'utf8')
  .split('\n')
  .map((l) => l.replace(/^#HttpOnly_/, ''))
  .filter((l) => l && !l.startsWith('#'))
  .map((l) => l.split('\t'))
  .filter((f) => f.length === 7)
  .map((f) => ({ name: f[5], value: f[6], url: base }));
if (!cookies.length) throw new Error('no session cookie in the jar');

const executablePath = cachedChromium();
const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
console.log(`browser: ${executablePath ?? chromium.executablePath()}`);
try {
  // NOTE=1 (C03, check-floating.sh): the floating note on STACK's container row (a floating tag) with the exact text and its button,
  // inside its row and the viewport; none on PIN's row (a version tag). Both stacks' detail saved at 1440 and 390
  // (NOTE_TAG, optional, goes into the file name: c03-ui-note<NOTE_TAG>-<stack>-<width>.png).
  if (process.env.NOTE) {
    const NOTE =
      'Floating tag. Quietus pins it to an exact image so updates are deliberate and can be undone. It cannot tell a minor update from a major one here, so every new image is treated as unclassified.';
    for (const [w, h] of [[1440, 900], [390, 844]]) {
      for (const [name, floats] of [[stack, true], [process.env.PIN, false]]) {
        const ctx = await browser.newContext({ viewport: { width: w, height: h } });
        await ctx.addCookies(cookies);
        const page = await ctx.newPage();
        await page.goto(base, { waitUntil: 'networkidle' });
        await page.getByRole('button', { name: 'Stacks', exact: true }).first().click();
        await page.getByTitle(name, { exact: true }).first().click();
        const current = page.getByText(/^Current: /).first();
        await current.waitFor({ timeout: 15_000 });
        const note = page.getByTestId('floating-note');
        if (floats) {
          await note.first().scrollIntoViewIfNeeded();
          check((await note.count()) === 1, `${w} ${name}: one floating note`, `count ${await note.count()}`);
          check(await note.first().isVisible(), `${w} ${name}: the note is visible`);
          check((await note.first().innerText()).trim() === `${NOTE}\nSwitch to a version tag`, `${w} ${name}: the note text is exact`, (await note.first().innerText()).trim());
          const row = await note.first().evaluate((el) => {
            const r = el.parentElement?.getBoundingClientRect();
            return r ? { left: r.left, right: r.right } : null;
          });
          const nb = await note.first().boundingBox();
          check(nb !== null && row !== null && nb.x >= row.left - 1 && nb.x + nb.width <= row.right + 1, `${w} ${name}: the note is inside its row`, nb && row ? `note ${Math.round(nb.x)}-${Math.round(nb.x + nb.width)} row ${Math.round(row.left)}-${Math.round(row.right)}` : 'no box');
          check(nb !== null && nb.x + nb.width <= w, `${w} ${name}: the note fits the viewport`);
          // Wraps instead of overflowing: the text box is no wider than the note.
          const over = await note.first().evaluate((el) => el.scrollWidth - el.clientWidth);
          check(over <= 0, `${w} ${name}: the note wraps (no overflow)`, `overflow ${over}px`);
        } else {
          await current.scrollIntoViewIfNeeded();
          check((await note.count()) === 0, `${w} ${name}: no floating note on a version tag`, `count ${await note.count()}`);
          check(!(await page.evaluate(() => document.body.innerText)).includes('Floating tag.'), `${w} ${name}: the note text is nowhere on the page`);
        }
        const scrollW = await page.evaluate(() => document.documentElement.scrollWidth);
        check(scrollW <= w, `${w} ${name}: no sideways scroll`, `scrollWidth ${scrollW}`);
        await page.screenshot({ path: path.join(out, `c03-ui-note${process.env.NOTE_TAG ?? ''}-${name}-${w}.png`) });
        await ctx.close();
      }
    }
    console.log(failed ? `FAILED ${failed}` : 'ALL PASS');
    process.exit(failed ? 1 : 0);
  }
  // REGISTRY=1 (C03, check-floating.sh): a registry pending update with its digest. The row shows Latest and an
  // enabled Update, no hold line, everything inside its card and the viewport.
  if (process.env.REGISTRY) {
    for (const [w, h] of [[1440, 900], [390, 844]]) {
      const ctx = await browser.newContext({ viewport: { width: w, height: h } });
      await ctx.addCookies(cookies);
      const page = await ctx.newPage();
      await page.goto(base, { waitUntil: 'networkidle' });
      await page.getByRole('button', { name: 'Stacks', exact: true }).first().click();
      await page.getByTitle(stack, { exact: true }).first().click();
      const upd = page.getByTestId('update-button');
      await upd.waitFor({ timeout: 15_000 });
      await upd.scrollIntoViewIfNeeded();
      check(await upd.isEnabled(), `${w}: Update is enabled on a registry pending update with a digest`, (await upd.innerText()).trim());
      check((await page.getByTestId('update-hold').count()) === 0, `${w}: no hold line on it`);
      const latest = page.getByText(/^Latest: latest$/).first();
      check(await latest.isVisible(), `${w}: the row shows Latest: latest`);
      const card = await upd.evaluate((el) => el.parentElement?.closest('.rounded-md, .rounded-lg, .rounded-xl')?.getBoundingClientRect().right ?? window.innerWidth);
      const ub = await upd.boundingBox();
      check(ub !== null && ub.x >= 0 && ub.x + ub.width <= Math.min(card, w) + 1, `${w}: Update button inside its card`, ub ? `right ${Math.round(ub.x + ub.width)} card right ${Math.round(card)}` : 'no box');
      check(card <= w, `${w}: the card fits the viewport`, `card right ${Math.round(card)} viewport ${w}`);
      const body = await page.evaluate(() => document.body.innerText);
      check(!/Held: Quietus found a newer image/.test(body), `${w}: nothing on the page says it is held`);
      const scrollW = await page.evaluate(() => document.documentElement.scrollWidth);
      check(scrollW <= w, `${w}: no sideways scroll`, `scrollWidth ${scrollW}`);
      await page.screenshot({ path: path.join(out, `c03-ui-registry-pending-${w}.png`) });
      await ctx.close();
    }
    console.log(failed ? `FAILED ${failed}` : 'ALL PASS');
    process.exit(failed ? 1 : 0);
  }
  // C04=<stage> (check-apply-ui.sh, C04 step 7): the rehearsal report, the recipe's steps and the approval screen.
  //   none:     a pending update with no rehearsal: the row says Not rehearsed.
  //   failed:   the plain swap failed on the copy: the badge says so and the drawer gives the reason.
  //   approve:  a passed recipe with a cost holds the update: the button says Review and approve, the drawer lists the
  //             steps and the costs, the click opens the approval screen; Decline at both widths, live stays on v1.
  //   protected: the same recipe on a PROTECTED stack with no recipeHold (C04 UI review P1-1): the button says Review
  //             and approve (recipeCosts), the click opens the approval screen (the server's 409); Decline at 390 px (live stays v1),
  //             at 1440 px Approve, then the typed-name dialog, then the update runs.
  //   settings: the Rehearsed updates card with its radio rows worded as asked.
  // Screenshots c04-ui-<stage>-<width>.png (c04-ui-recipe-steps-<width>.png for the drawer in the approve stage).
  if (process.env.C04) {
    const stage = process.env.C04;
    const fits = async (page, w, what) => {
      const scrollW = await page.evaluate(() => document.documentElement.scrollWidth);
      check(scrollW <= w, `${w} ${what}: no sideways scroll`, `scrollWidth ${scrollW}`);
    };
    const inside = async (loc, w, what) => {
      const past = await loc.evaluate((d) => {
        const r = d.getBoundingClientRect().right;
        return [...d.querySelectorAll('*')].filter((e) => e.getBoundingClientRect().right > r + 1).map((e) => e.textContent?.slice(0, 40));
      });
      const box = await loc.boundingBox();
      check(box !== null && box.x >= 0 && box.x + box.width <= w + 1, `${w} ${what}: fits the viewport`, box ? `x ${Math.round(box.x)} width ${Math.round(box.width)}` : 'no box');
      check(past.length === 0, `${w} ${what}: nothing runs past its edge`, past.join(' | '));
    };
    // C04 UI review P3: after Decline, live is still v1 and the update still pending (read from the API, not assumed).
    const stillV1 = async (ctx, w) => {
      const r = await ctx.request.get(base + '/api/stacks');
      const s = (await r.json()).stacks.find((x) => x.name === stack);
      const app = s?.containers.find((c) => c.serviceName === 'app');
      check(r.ok() && /:1$/.test(app?.image ?? '') && s?.pendingUpdate?.newTag === '2', `${w}: after Decline live is still v1 and the update pending`, `image ${app?.image}, pending ${s?.pendingUpdate?.newTag}`);
    };
    // 390 first: in the protected stage the 390 pass declines and the 1440 pass approves (the update then runs).
    for (const [w, h] of [[390, 844], [1440, 900]]) {
      const ctx = await browser.newContext({ viewport: { width: w, height: h } });
      await ctx.addCookies(cookies);
      const page = await ctx.newPage();
      await page.goto(base, { waitUntil: 'networkidle' });
      if (stage === 'settings') {
        await page.getByRole('button', { name: 'Settings', exact: true }).first().click();
        const card = page.getByTestId('settings-rehearsal');
        await card.waitFor({ timeout: 15_000 });
        await card.scrollIntoViewIfNeeded();
        const text = (await card.innerText()).replace(/\s+/g, ' ');
        check(text.includes('Wait: the update waits for you and lists what will be lost'), `${w}: Wait row worded as asked`);
        check(text.includes('Warn: the update runs and the alert lists what was lost'), `${w}: Warn row worded as asked`);
        check(text.includes('Protected stacks always wait.'), `${w}: protected stacks line`);
        check((await card.locator('input[type=radio][value=wait]').isChecked()) === true, `${w}: Wait is the chosen policy (the default)`);
        check(/migrat/.test(await page.locator('#ladder-stop-patterns').inputValue()), `${w}: the stop patterns box shows the defaults`);
        check((await page.locator('#rehearsal-max-age').inputValue()) === '24', `${w}: rehearsal max age shows 24 h`);
        await inside(card, w, 'settings card');
        await fits(page, w, 'settings');
        await card.screenshot({ path: path.join(out, `c04-ui-settings-${w}.png`) });
        await ctx.close();
        continue;
      }
      await page.getByRole('button', { name: 'Stacks', exact: true }).first().click();
      await page.getByTitle(stack, { exact: true }).first().click();
      const upd = page.getByTestId('update-button');
      await upd.waitFor({ timeout: 15_000 });
      if (stage === 'none') {
        const none = page.getByTestId('rehearsal-none');
        await none.waitFor({ timeout: 15_000 });
        await none.scrollIntoViewIfNeeded();
        check((await none.innerText()).trim() === 'Not rehearsed', `${w}: the row says Not rehearsed`);
        check((await page.getByTestId('rehearsal-badge').count()) === 0, `${w}: no result badge without a rehearsal`);
        await fits(page, w, 'not rehearsed');
        await page.screenshot({ path: path.join(out, `c04-ui-not-rehearsed-${w}.png`) });
      } else if (stage === 'failed') {
        const badge = page.getByTestId('rehearsal-badge');
        await badge.waitFor({ timeout: 15_000 });
        check(/^Rehearsal failed/.test((await badge.innerText()).trim()), `${w}: badge says the rehearsal failed`, (await badge.innerText()).trim());
        await badge.click();
        const drawer = page.getByTestId('rehearsal-drawer');
        await drawer.waitFor({ timeout: 10_000 });
        const text = (await drawer.innerText()) ?? '';
        check(/reasons/i.test(text) && /NEW_FLAG must be 1/.test(text), `${w}: the report says why (NEW_FLAG must be 1)`);
        await inside(drawer, w, 'failed report');
        await fits(page, w, 'failed report');
        await page.screenshot({ path: path.join(out, `c04-ui-report-failed-${w}.png`) });
      } else if (stage === 'approve') {
        await upd.scrollIntoViewIfNeeded();
        check((await upd.innerText()).trim() === 'Review and approve', `${w}: the button says Review and approve`, (await upd.innerText()).trim());
        const badge = page.getByTestId('rehearsal-badge');
        check(/^Rehearsal passed/.test((await badge.innerText()).trim()), `${w}: badge says the recipe rehearsal passed`, (await badge.innerText()).trim());
        await badge.click();
        const drawer = page.getByTestId('rehearsal-drawer');
        await drawer.waitFor({ timeout: 10_000 });
        const steps = drawer.getByTestId('recipe-steps');
        await steps.waitFor({ timeout: 10_000 });
        const st = await steps.innerText();
        check(st.includes('In conf/app.env, change "NEW_FLAG=0" to "NEW_FLAG=1"') && /Run app on image sha256:/.test(st), `${w}: the drawer lists the recipe's steps`, st.replace(/\s+/g, ' ').slice(0, 160));
        check(/What will be lost/.test(st) && st.includes(process.env.COST ?? '?'), `${w}: the drawer lists the recipe's cost`);
        await steps.scrollIntoViewIfNeeded();
        await inside(drawer, w, 'recipe drawer');
        await page.screenshot({ path: path.join(out, `c04-ui-recipe-steps-${w}.png`) });
        await page.keyboard.press('Escape');
        await drawer.waitFor({ state: 'detached', timeout: 5_000 });
        await upd.click();
        const dlg = page.getByTestId('recipe-approval');
        await dlg.waitFor({ timeout: 10_000 });
        await dlg.getByTestId('recipe-steps').waitFor({ timeout: 10_000 });
        const dt = await dlg.innerText();
        check(dt.includes(process.env.COST ?? '?') && /What will be lost/.test(dt), `${w}: the approval screen says what will be lost`);
        check(dt.includes('In conf/app.env, change "NEW_FLAG=0" to "NEW_FLAG=1"'), `${w}: the approval screen lists the steps`);
        check(/Rehearsal passed/.test(dt), `${w}: the approval screen shows the last rehearsal`);
        check(await dlg.getByTestId('approval-approve').isEnabled(), `${w}: Approve and update is enabled`);
        await inside(dlg, w, 'approval screen');
        await fits(page, w, 'approval screen');
        await page.screenshot({ path: path.join(out, `c04-ui-approval-${w}.png`) });
        await dlg.getByTestId('approval-decline').click();
        await dlg.waitFor({ state: 'detached', timeout: 5_000 });
        await page.getByText(/^Declined: /).first().waitFor({ timeout: 5_000 });
        await stillV1(ctx, w);
      } else if (stage === 'protected') {
        await upd.scrollIntoViewIfNeeded();
        check((await upd.innerText()).trim() === 'Review and approve', `${w}: no recipeHold, but the recipe costs something: the button says Review and approve`, (await upd.innerText()).trim());
        await upd.click();
        const dlg = page.getByTestId('recipe-approval');
        await dlg.waitFor({ timeout: 15_000 });
        await dlg.getByTestId('recipe-steps').waitFor({ timeout: 10_000 });
        const dt = await dlg.innerText();
        check(dt.includes(process.env.COST ?? '?') && /What will be lost/.test(dt), `${w}: the plain click opened the approval screen with the cost`);
        check(/Rehearsal passed/.test(dt), `${w}: the approval screen shows the rehearsal of this recipe`);
        check((await page.locator('#confirm-name-input').count()) === 0, `${w}: the approval screen comes before the typed name`);
        await inside(dlg, w, 'protected approval screen');
        await fits(page, w, 'protected approval screen');
        await page.screenshot({ path: path.join(out, `c04-ui-protected-approval-${w}.png`) });
        if (w === 390) {
          await dlg.getByTestId('approval-decline').click();
          await dlg.waitFor({ state: 'detached', timeout: 5_000 });
          await page.getByText(/^Declined: /).first().waitFor({ timeout: 5_000 });
          await stillV1(ctx, w);
        } else {
          await dlg.getByTestId('approval-approve').click();
          await dlg.waitFor({ state: 'detached', timeout: 5_000 });
          const name = page.locator('#confirm-name-input');
          await name.waitFor({ timeout: 15_000 });
          const nameDlg = page.getByRole('dialog').filter({ has: name });
          check(/update/i.test(await nameDlg.innerText()), `${w}: then the typed-name dialog asks for the stack's name to update it`);
          await page.screenshot({ path: path.join(out, `c04-ui-protected-name-${w}.png`) });
          await name.fill(stack);
          await nameDlg.getByRole('button', { name: 'Update', exact: true }).click();
          // Done when the pending update is gone (the button with it), or the status line says it failed.
          const failedMsg = page.getByText(/^Update failed/).first();
          await Promise.race([upd.waitFor({ state: 'detached', timeout: 300_000 }), failedMsg.waitFor({ timeout: 300_000 })]);
          check((await failedMsg.count()) === 0, `${w}: Approve and the typed name run the update`, (await failedMsg.count()) ? await failedMsg.innerText() : 'pending update cleared');
          await page.screenshot({ path: path.join(out, `c04-ui-protected-approved-${w}.png`) });
        }
      }
      await ctx.close();
    }
    console.log(failed ? `FAILED ${failed}` : 'ALL PASS');
    process.exit(failed ? 1 : 0);
  }
  // HOLD=1: the pending update is held by a recipe; the row shows why and the way out (C01 round 3).
  if (process.env.HOLD) {
    for (const [w, h] of [[1440, 900], [390, 844]]) {
      const ctx = await browser.newContext({ viewport: { width: w, height: h } });
      await ctx.addCookies(cookies);
      const page = await ctx.newPage();
      await page.goto(base, { waitUntil: 'networkidle' });
      await page.getByRole('button', { name: 'Stacks', exact: true }).first().click();
      await page.getByTitle(stack, { exact: true }).first().click();
      const hold = page.getByTestId('recipe-hold');
      await hold.waitFor({ timeout: 15_000 });
      await hold.scrollIntoViewIfNeeded();
      const text = (await hold.innerText()).trim();
      const hb = await hold.boundingBox();
      const card = await hold.evaluate((el) => el.parentElement?.closest('.rounded-md, .rounded-lg, .rounded-xl')?.getBoundingClientRect().right ?? window.innerWidth);
      check(hb !== null && hb.x + hb.width <= Math.min(card, w) + 1, `${w}: hold badge stays inside its card`, hb ? `right ${Math.round(hb.x + hb.width)} card right ${Math.round(card)}` : 'no box');
      check(card <= w, `${w}: the card holding the hold badge fits the viewport`, `card right ${Math.round(card)} viewport ${w}`);
      check(/^Held: .+\. Way out: .*delete the recipe\.$/.test(text), `${w}: hold badge gives the reason and the way out`, text);
      check((text.match(/delete the recipe|delete it/g) ?? []).length === 1, `${w}: the hold says its way out once`, text);
      // C01-ui P3-8: the earlier run's badge under a hold says what it was for and is not a plain green pass.
      const earlier = (await page.getByTestId('rehearsal-badge').innerText({ timeout: 5_000 }).catch(() => '')).trim();
      check(/ · (no recipe|recipe \S+)/.test(earlier), `${w}: the earlier rehearsal under the hold says what it was for`, earlier);
      const scrollW = await page.evaluate(() => document.documentElement.scrollWidth);
      check(scrollW <= w, `${w}: no sideways scroll with the hold badge`, `scrollWidth ${scrollW}`);
      await page.screenshot({ path: path.join(out, `c01-ui-hold-${w}.png`) });
      await ctx.close();
    }
    console.log(failed ? `FAILED ${failed}` : 'ALL PASS');
    process.exit(failed ? 1 : 0);
  }
  for (const [w, h, first] of [[1440, 900, true], [390, 844, false]]) {
    const ctx = await browser.newContext({ viewport: { width: w, height: h } });
    await ctx.addCookies(cookies);
    const page = await ctx.newPage();
    await page.goto(base, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Stacks', exact: true }).first().click();
    await page.getByTitle(stack, { exact: true }).first().click();
    const btn = page.getByTestId('rehearse-button');
    await btn.waitFor({ timeout: 15_000 });
    check((await btn.textContent())?.trim() === 'Rehearse', `${w}: Rehearse button on the pending update row`, `text "${(await btn.textContent())?.trim()}"`);
    const badge = page.getByTestId('rehearsal-badge');
    if (first) {
      check((await badge.count()) === 0, `${w}: no badge before the first rehearsal`);
      await btn.click();
      await page.getByText('Rehearsing...').first().waitFor({ timeout: 15_000 });
      check(await btn.isDisabled(), `${w}: button disabled while the rehearsal runs`);
      await page.screenshot({ path: path.join(out, `c01-ui-running-${w}.png`) });
      await page.getByText(/^Rehearsal (passed|failed|advisory)|^Not rehearsed/).first().waitFor({ timeout: 300_000 });
    } else {
      await badge.waitFor({ timeout: 15_000 });
    }
    const label = (await badge.textContent())?.trim();
    // The fixture's pending digest is the image it already runs: a self-compare, so the badge is neutral, never green
    // and never "counts for auto-update" (C01-ui final). With notes: app reads the same site dir web serves.
    check(/^Rehearsal passed( with notes)? · same image$/.test(label ?? ''), `${w}: badge (self-compare reads neutral)`, `"${label}"`);
    const cls = (await badge.locator('*').first().getAttribute('class')) ?? '';
    check(cls !== '' && !/emerald|green/.test(cls), `${w}: badge is not green`, cls);
    await badge.scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(out, `c01-ui-badge-${w}.png`) });
    await badge.click();
    const drawer = page.getByTestId('rehearsal-drawer');
    await drawer.waitFor({ timeout: 10_000 });
    const text = (await drawer.textContent()) ?? '';
    check(/Mounts/.test(text) && /= overlay/.test(text), `${w}: drawer lists the mounts by class`);
    check(/Services/.test(text) && /settled/.test(text), `${w}: drawer lists the services' settle times`);
    check(/result: passed/.test(text), `${w}: drawer shows the log`);
    const old = /old \((?:registry digest|image id)\) (\S*sha256:[0-9a-f]{64})/.exec(text);
    check(old !== null, `${w}: drawer old is the live digest, not "-"`, old ? old[1] : text.slice(text.indexOf('old'), text.indexOf('old') + 40));
    const neu = /new \(registry digest\) (\S*sha256:[0-9a-f]{64})/.exec(text);
    const repo = (v) => (v && v.includes('@') ? v.slice(0, v.indexOf('@')) : null);
    check(!!old && !!neu && repo(old[1]) !== null && repo(old[1]) === repo(neu[1]), `${w}: drawer old and new in one format (repo@digest)`, `${old?.[1].slice(0, 40)}… / ${neu?.[1].slice(0, 40)}…`);
    check(/compared the image with itself/.test(text) && !/counts for auto-update/.test(text), `${w}: drawer says self-compare and no "counts for auto-update"`);
    if (process.env.QT_INJECT_OVERFLOW) {
      // Shows the overflow check below can go red: one unbreakable line wider than the drawer, then the same check.
      await drawer.evaluate((d) => { const e = document.createElement('div'); e.textContent = `injected sha256:${'f'.repeat(200)}`; e.style.whiteSpace = 'nowrap'; d.appendChild(e); });
    }
    const box = await drawer.boundingBox();
    check(box !== null && box.x >= 0 && box.x + box.width <= w + 1, `${w}: drawer fits the viewport`, box ? `x ${Math.round(box.x)} width ${Math.round(box.width)}` : 'no box');
    // No line inside the drawer runs past its right edge (a long digest in prose did at 390 px).
    const past = await drawer.evaluate((d) => { const r = d.getBoundingClientRect().right; return [...d.querySelectorAll('*')].filter((e) => e.getBoundingClientRect().right > r + 1 || (getComputedStyle(e).overflowX === 'visible' && e.scrollWidth > e.clientWidth + 1)).map((e) => e.textContent?.slice(0, 40)); });
    check(past.length === 0, `${w}: nothing in the drawer runs past its edge`, past.join(' | '));
    const scrollW = await page.evaluate(() => document.documentElement.scrollWidth);
    check(scrollW <= w, `${w}: no sideways scroll`, `scrollWidth ${scrollW}`);
    await page.screenshot({ path: path.join(out, `c01-ui-drawer-${w}.png`) });
    await page.keyboard.press('Escape');
    await drawer.waitFor({ state: 'detached', timeout: 5_000 });
    check(true, `${w}: Escape closes the drawer`);
    await ctx.close();
  }
} finally {
  await browser.close();
}
console.log(failed ? `FAILED ${failed}` : 'ALL PASS');
process.exit(failed ? 1 : 0);

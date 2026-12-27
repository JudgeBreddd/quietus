// The one Chromium lookup (T08): newest chromium-<build>/chrome-linux*/chrome in the Playwright cache, or undefined
// (then playwright's own default applies). The pinned playwright-core wants one build and the cache may hold another
// (the dev-space image installs a newer one), so the newest present is used and nothing is ever downloaded.
// Cache: PLAYWRIGHT_BROWSERS_PATH, else ~/.cache/ms-playwright.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function cachedChromium() {
  const cache = process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(os.homedir(), '.cache', 'ms-playwright');
  const dirs = fs.existsSync(cache) ? fs.readdirSync(cache).filter((d) => /^chromium-\d+$/.test(d)) : [];
  dirs.sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
  for (const d of dirs) {
    for (const sub of ['chrome-linux64', 'chrome-linux']) {
      const p = path.join(cache, d, sub, 'chrome');
      if (fs.existsSync(p)) return p;
    }
  }
  return undefined;
}

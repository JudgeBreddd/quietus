// Quietus's service worker: it only shows alerts and opens the stack when one is tapped. It keeps no page, file or
// answer, so an update of Quietus is never hidden behind an old copy.
self.addEventListener('install', (event) => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

// Each push shows one alert, since iOS ends a site's alerts after silent ones. A stack's next alert replaces its last.
self.addEventListener('push', (event) => {
  let said = {};
  try {
    said = event.data.json() ?? {};
  } catch {
    // Unreadable: the words below still say that something waits.
  }
  const { title = 'Quietus', body = 'Something in Quietus needs you', stack, badge } = said;
  const number = Number.isInteger(badge) ? (badge ? self.navigator.setAppBadge?.(badge) : self.navigator.clearAppBadge?.()) : undefined;
  event.waitUntil(
    Promise.all([
      self.registration.showNotification(title, { body, tag: stack ?? 'quietus', renotify: true, icon: '/app/icon-192.png', data: { stack } }),
      Promise.resolve(number).catch(() => {}),
    ]),
  );
});

// A tap opens that stack: in a Quietus already open, with no reload (lib/push.ts), else in a new window.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const stack = event.notification.data?.stack;
  event.waitUntil(
    (async () => {
      const pages = await self.clients.matchAll({ type: 'window' });
      const page = pages.find((p) => p.focused) ?? pages.find((p) => p.visibilityState === 'visible') ?? pages[0];
      if (!page) return void (await self.clients.openWindow(stack ? `/#/stacks/${encodeURIComponent(stack)}` : '/'));
      if (stack) page.postMessage({ quietusOpen: stack });
      await page.focus();
    })(),
  );
});

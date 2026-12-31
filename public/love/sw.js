self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('push', (e) => {
  const d = e.data?.json() ?? {};
  e.waitUntil(Promise.all([
    self.registration.showNotification(d.title ?? '❤️', { body: d.body, icon: '/love/icon.png', tag: 'heart', renotify: true, vibrate: [90, 60, 160], data: d.url }),
    self.clients.matchAll({ type: 'window' }).then((all) => all.forEach((c) => c.postMessage('heart'))),
  ]));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window' }).then((all) => (all[0] ? all[0].focus() : self.clients.openWindow(e.notification.data))));
});

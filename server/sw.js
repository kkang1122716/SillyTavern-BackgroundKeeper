/**
 * Service worker of Paw Post. It only shows notifications.
 * It has no fetch handler and a scope of its own (/api/plugins/bg-keeper/), so it never touches SillyTavern's
 * requests or another service worker.
 */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
    let data = {};
    try { data = event.data.json(); } catch { /* Shown with the default text */ }
    event.waitUntil(show(data));
});

/**
 * A new notification for every message, and the older one of the same chat goes. Replacing it in place is easily missed:
 * phones may leave it where it was, without a sign that there is something new.
 */
async function show({ title, body, icon, tag, mode }) {
    const group = tag || 'bg-keeper';
    const older = (await self.registration.getNotifications()).filter(x => (x.data?.group ?? x.tag) === group);
    const own = `${group}#${Date.now()}`;
    await self.registration.showNotification(title || 'SillyTavern', {
        body: body || '',
        icon: icon || '/img/apple-icon-192x192.png',
        badge: '/img/apple-icon-72x72.png',
        tag: own,
        data: { group },
        timestamp: Date.now(),
        silent: mode === 'popup',
    });
    older.forEach(notification => notification.close());
    if (mode === 'sound') {
        // Browsers cannot play a sound without a notification here, so it is taken away again after it rang
        await new Promise(resolve => setTimeout(resolve, 3500));
        (await self.registration.getNotifications({ tag: own })).forEach(notification => notification.close());
    }
}

self.addEventListener('notificationclick', (event) => {
    event.notification.close();
    event.waitUntil((async () => {
        const pages = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        const page = pages.find(x => new URL(x.url).pathname === '/') ?? pages[0];
        if (page) return page.focus();
        return self.clients.openWindow('/');
    })());
});

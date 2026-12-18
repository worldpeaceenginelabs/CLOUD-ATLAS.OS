// Only here so that the app may show notifications. No "fetch" handler: nothing is intercepted or cached.

// A tap on the notification brings the app to the front.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then((open) => (open[0] ? open[0].focus() : self.clients.openWindow('/'))),
  );
});

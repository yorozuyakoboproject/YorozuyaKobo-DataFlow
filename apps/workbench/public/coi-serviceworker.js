/*!
 * Lightweight COOP/COEP (credentialless) Service Worker helper for static hosts
 * without custom HTTP header support (such as GitHub Pages).
 * On Vercel and local dev servers where `crossOriginIsolated` is already true,
 * this script exits immediately without registering a service worker.
 */
if (typeof window === 'undefined') {
  self.addEventListener('install', () => {
    self.skipWaiting();
  });

  self.addEventListener('activate', (event) => {
    event.waitUntil(self.clients.claim());
  });

  self.addEventListener('fetch', (event) => {
    const req = event.request;
    if (req.cache === 'only-if-cached' && req.mode !== 'same-origin') return;
    const url = new URL(req.url);
    if (url.origin !== self.location.origin) return;

    event.respondWith(
      fetch(req)
        .then((response) => {
          if (response.status === 0) return response;
          const headers = new Headers(response.headers);
          headers.set('Cross-Origin-Opener-Policy', 'same-origin');
          headers.set('Cross-Origin-Embedder-Policy', 'credentialless');
          return new Response(response.body, {
            status: response.status,
            statusText: response.statusText,
            headers,
          });
        })
        .catch((err) => {
          console.error('[coi-sw] fetch failed:', err);
          throw err;
        }),
    );
  });
} else {
  (() => {
    const reloadKey = 'wb:coi-sw-reloaded';
    if (window.crossOriginIsolated) {
      try {
        sessionStorage.removeItem(reloadKey);
      } catch {
        /* ignore restricted storage */
      }
      return;
    }
    if (!window.isSecureContext || !('serviceWorker' in navigator)) return;
    const currentScript = document.currentScript;
    const swUrl = currentScript && 'src' in currentScript && currentScript.src ? currentScript.src : './coi-serviceworker.js';

    const triggerOnce = () => {
      try {
        if (!window.crossOriginIsolated && !sessionStorage.getItem(reloadKey)) {
          sessionStorage.setItem(reloadKey, '1');
          window.location.reload();
        }
      } catch {
        /* ignore restricted storage */
      }
    };

    const watchWorker = (worker) => {
      if (!worker) return;
      if (worker.state === 'activated') {
        triggerOnce();
        return;
      }
      worker.addEventListener('statechange', () => {
        if (worker.state === 'activated') triggerOnce();
      });
    };

    navigator.serviceWorker.addEventListener('controllerchange', triggerOnce);

    navigator.serviceWorker
      .register(swUrl)
      .then((reg) => {
        if (reg.active && !navigator.serviceWorker.controller) {
          triggerOnce();
          return;
        }
        watchWorker(reg.installing || reg.waiting);
        reg.addEventListener('updatefound', () => {
          watchWorker(reg.installing);
        });
      })
      .catch(() => {
        /* Gracefully stay in Transferable Pool mode if SW registration is blocked */
      });
  })();
}

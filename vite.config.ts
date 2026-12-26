import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    {
      name: 'inline-apple-touch-icon',
      transformIndexHtml(html) {
        // Safari's Home Screen installer can fall back to a monogram when its icon fetch fails.
        const icon = readFileSync(new URL('./public/apple-touch-icon-v3.png', import.meta.url));
        return html.replace('href="/apple-touch-icon-v3.png"', `href="data:image/png;base64,${icon.toString('base64')}"`);
      }
    },
    VitePWA({
      registerType: 'autoUpdate',
      injectRegister: 'inline',
      includeAssets: [
        'apple-touch-icon.png',
        'apple-touch-icon-v2.png',
        'apple-touch-icon-v3.png',
        'apple-touch-icon-precomposed.png',
        'icon-192.png',
        'icon-512.png',
        'favicon.png'
      ],
      manifest: {
        id: '/?app=pulsewrap',
        scope: '/',
        name: 'PulseWrap',
        short_name: 'PulseWrap',
        description: 'Offline & online music player, total tracker, and personal Wrapped',
        theme_color: '#09090b',
        background_color: '#09090b',
        display: 'standalone',
        orientation: 'portrait',
        start_url: '/',
        icons: [
          {
            src: '/apple-touch-icon-v3.png',
            sizes: '180x180',
            type: 'image/png'
          },
          {
            src: '/icon-192.png',
            sizes: '192x192',
            type: 'image/png',
            purpose: 'any maskable'
          },
          {
            src: '/icon-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any maskable'
          }
        ]
      },
      workbox: {
        skipWaiting: true,
        clientsClaim: true,
        cleanupOutdatedCaches: true,
        globPatterns: ['**/*.{js,css,html,png,ico,woff2}'],
        navigateFallback: '/index.html',
        navigateFallbackDenylist: [/^\/api\//, /^\/certs\//],
        runtimeCaching: [
          {
            urlPattern: /^\/api\/(stats|wrapped|playlists|settings)/,
            handler: 'NetworkFirst',
            options: {
              cacheName: 'api-metadata-cache-v2',
              networkTimeoutSeconds: 3,
              expiration: {
                maxEntries: 100,
                maxAgeSeconds: 60 * 60 * 24 * 30
              }
            }
          },
          {
            urlPattern: /^\/api\/covers\//,
            handler: 'CacheFirst',
            options: {
              cacheName: 'cover-art-cache-v2',
              expiration: {
                maxEntries: 1000,
                maxAgeSeconds: 60 * 60 * 24 * 90
              }
            }
          }
        ]
      }
    })
  ],
  server: {
    proxy: {
      '/api': 'http://127.0.0.1:4580',
      '/certs': 'http://127.0.0.1:4580'
    }
  },
  build: {
    outDir: 'dist/client',
    emptyOutDir: true
  }
});

import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      registerType: 'autoUpdate',
      // Use public/manifest.webmanifest as single source of truth
      manifest: false,
      includeAssets: [
        'favicon.ico',
        'favicon.svg',
        'apple-touch-icon.png',
        'icon-192.png',
        'icon-512.png',
        'maskable-512.png',
        'manifest.webmanifest',
      ],
      workbox: {
        skipWaiting: true,
        clientsClaim: true,
        cleanupOutdatedCaches: true,
        globPatterns: ['**/*.{js,css,html,svg,png,webmanifest,woff2}'],
        navigateFallbackDenylist: [/^\/api\//],
        // Keep maplibre-gl worker/bundle precache safe under default 2 MiB limit
        maximumFileSizeToCacheInBytes: 4 * 1024 * 1024,
        runtimeCaching: [
          {
            urlPattern: /^https:\/\/fonts\.(?:googleapis|gstatic)\.com\/.*/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'dipjkt-fonts',
              expiration: {
                maxEntries: 16,
                maxAgeSeconds: 60 * 60 * 24 * 90,
              },
              cacheableResponse: {
                statuses: [0, 200],
              },
            },
          },
          {
            urlPattern: /^https:\/\/(?:tiles\.openfreemap\.org|basemaps\.cartocdn\.com)\/.*/i,
            handler: 'StaleWhileRevalidate',
            options: {
              cacheName: 'dipjkt-map-tiles',
              expiration: {
                maxEntries: 120,
                maxAgeSeconds: 60 * 60 * 24 * 7,
              },
              cacheableResponse: {
                statuses: [0, 200],
              },
            },
          },
        ],
      },
      devOptions: {
        enabled: false,
      },
    }),
  ],
  server: {
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8080',
        changeOrigin: true,
      },
    },
  },
  build: {
    target: 'es2022',
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (/[\\/]node_modules[\\/]maplibre-gl[\\/]/.test(id)) return 'maplibre';
          if (/[\\/]node_modules[\\/]framer-motion[\\/]/.test(id)) return 'motion';
          if (/[\\/]node_modules[\\/](?:i18next|react-i18next)[\\/]/.test(id)) {
            return 'i18n';
          }
          if (/(?:^|[\\/])data[\\/]transit_network\.json(?:\?.*)?$/.test(id)) {
            return 'transit-data';
          }
          if (/(?:^|[\\/])data[\\/]dipml_traffic\.json(?:\?.*)?$/.test(id)) {
            return 'dipml-data';
          }
          return undefined;
        },
      },
    },
  },
});

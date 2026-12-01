import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'

export default defineConfig({
  build: {
    sourcemap: false,
  },
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['favicon-32x32.png', 'apple-touch-icon.png', 'sk-logo.png', 'sk-logo.jpg'],
      manifest: {
        name: 'SK Cargo',
        short_name: 'SK Cargo',
        description: 'Thai ⇄ Myanmar parcel management and logistics service',
        theme_color: '#1E75BB',
        background_color: '#FAF9F6',
        display: 'standalone',
        orientation: 'portrait',
        icons: [
          {
            src: '/pwa-192x192.png',
            sizes: '192x192',
            type: 'image/png',
          },
          {
            src: '/pwa-512x512.png',
            sizes: '512x512',
            type: 'image/png',
          },
          {
            src: '/pwa-512x512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any maskable',
          },
        ],
      },
      workbox: {
        cleanupOutdatedCaches: true,
        globPatterns: ['**/*.{js,css,html,ico,svg,woff2}'],
        globIgnores: ['**/images/truck-hero.png'],
        runtimeCaching: [
          {
            // Strictly cache ONLY known same-origin public static assets — NEVER private Supabase photos!
            urlPattern: ({ url, request }) =>
              request.destination === 'image' &&
              url.origin === self.location.origin &&
              /^\/(images\/|sk-logo|pwa-|favicon|apple-touch-icon)/.test(url.pathname),
            handler: 'CacheFirst',
            options: {
              cacheName: 'public-static-images-v2',
              expiration: {
                maxEntries: 25,
                maxAgeSeconds: 60 * 60 * 24 * 30, // 30 Days
              },
            },
          },
        ],
      },
    }),
  ],
})

import { fileURLToPath, URL } from 'node:url'

import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import tailwindcss from '@tailwindcss/vite'
import { VitePWA } from 'vite-plugin-pwa'

// https://vite.dev/config/
export default defineConfig({
  // vue-i18n's default message compiler uses new Function(), which the CSP (no 'unsafe-eval') blocks.
  define: {
    __INTLIFY_JIT_COMPILATION__: true,
  },
  plugins: [
    vue(),
    tailwindcss(),
    VitePWA({
      registerType: 'prompt',
      manifest: {
        name: 'Voenix Shop',
        short_name: 'Voenix',
        lang: 'de',
        start_url: '/',
        display: 'standalone',
        background_color: '#ffffff',
        theme_color: '#ffffff',
        icons: [
          {
            src: '/favicon.svg',
            sizes: 'any',
            type: 'image/svg+xml',
          },
        ],
      },
      workbox: {
        // A first visit installs the worker after the page loaded. Claiming that page puts its
        // lazy chunks behind the precache, so a deployment during the visit cannot take them away.
        clientsClaim: true,
        globPatterns: ['**/*.{js,css,html,svg}'],
        navigateFallback: '/index.html',
        navigateFallbackDenylist: [
          /^\/api\//,
          /^\/images\//,
          /^\/robots\.txt$/,
          /^\/sitemap\.xml$/,
        ],
        runtimeCaching: [
          {
            urlPattern: /\/images\//,
            handler: 'CacheFirst',
            options: {
              cacheName: 'image-cache',
              expiration: { maxEntries: 200, maxAgeSeconds: 30 * 24 * 60 * 60 },
            },
          },
        ],
      },
    }),
  ],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    proxy: {
      '/api': {
        target: 'http://localhost:8080',
        changeOrigin: true,
      },
      '/images': {
        target: 'http://localhost:8080',
        changeOrigin: true,
      },
    },
  },
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            // Vendor: Vue ecosystem
            {
              name: 'vendor-vue',
              test: /node_modules[\\/](vue|pinia|@vue[\\/]|reka-ui)/,
              priority: 20,
            },
            // Vendor: everything else in node_modules
            {
              name: 'vendor',
              test: /node_modules/,
              priority: 10,
            },
          ],
        },
        // Dynamic chunk naming for route-based code splitting
        chunkFileNames: (chunkInfo) => {
          const facadeModuleId = chunkInfo.facadeModuleId || ''

          // Admin views go into admin folder
          if (facadeModuleId.includes('/views/admin/')) {
            return 'assets/admin/[name]-[hash].js'
          }
          // Shop views go into shop folder
          if (facadeModuleId.includes('/views/shop/')) {
            return 'assets/shop/[name]-[hash].js'
          }
          // Auth views
          if (facadeModuleId.includes('/views/auth/')) {
            return 'assets/auth/[name]-[hash].js'
          }
          // Everything else
          return 'assets/[name]-[hash].js'
        },
      },
    },
    sourcemap: false,
    // Optimize chunk size
    chunkSizeWarningLimit: 1000,
  },
})

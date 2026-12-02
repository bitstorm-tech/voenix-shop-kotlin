import { fileURLToPath, URL } from 'node:url'

import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import tailwindcss from '@tailwindcss/vite'

// https://vite.dev/config/
export default defineConfig({
  // vue-i18n's default message compiler uses new Function(), which the CSP (no 'unsafe-eval') blocks.
  define: {
    __INTLIFY_JIT_COMPILATION__: true,
  },
  plugins: [vue(), tailwindcss()],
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

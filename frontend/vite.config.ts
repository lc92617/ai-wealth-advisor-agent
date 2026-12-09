import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
  base: '/wealth-advisor/',
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      '/wealth-advisor/api': { target: 'http://localhost:8080' },

    },
  },
})

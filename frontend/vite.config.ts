import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
  // 生产构建时所有静态资源路径都会带上此前缀，支持通过二级路径 /wealth-advisor 访问
  base: '/wealth-advisor/',
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      '/wealth-advisor/api': {
        target: 'http://localhost:8002',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/wealth-advisor/, ''),
      },
    },
  },
})

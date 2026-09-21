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
      // 独立报告页：代理到后端，避免被 SPA 路由吞掉（与 nginx 生产配置对应）
      '/wealth-advisor/fear-greed/report': {
        target: 'http://localhost:8002',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/wealth-advisor/, ''),
      },
      // 通用 Agent 接口：代理到 agent-server（SSE 流式，不缓冲）
      // 注意：必须放在通用 /wealth-advisor/api 之前，更长前缀优先匹配
      '/wealth-advisor/api/agent': {
        target: 'http://localhost:8003',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/wealth-advisor/, ''),
      },
      '/wealth-advisor/api': {
        target: 'http://localhost:8002',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/wealth-advisor/, ''),
      },
    },
  },
})

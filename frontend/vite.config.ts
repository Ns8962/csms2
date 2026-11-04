import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // Same-origin in dev: the NestJS API runs on :3000 under /api.
    // 127.0.0.1, not "localhost": on Windows "localhost" can resolve to IPv6 (::1), where another
    // process (Docker/WSL) may answer on 3000 and return 404. The backend listens on IPv4.
    proxy: {
      '/api': { target: 'http://127.0.0.1:3000', changeOrigin: true },
    },
  },
})

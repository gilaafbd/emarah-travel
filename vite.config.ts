import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const runtime = fileURLToPath(new URL('./src/web/jsx-runtime.ts', import.meta.url))
export default defineConfig({
  plugins: [react({ jsxImportSource: 'et' })],
  resolve: { alias: { 'et/jsx-runtime': runtime, 'et/jsx-dev-runtime': runtime } },
  build: { outDir: 'dist', chunkSizeWarningLimit: 900 },
  server: { proxy: { '/api': 'http://127.0.0.1:8080' } },
})

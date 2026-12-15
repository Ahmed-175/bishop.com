import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Renderer-only Vite config. The Electron main and preload processes are
// compiled separately with TypeScript (see tsconfig.electron.json).
export default defineConfig({
  base: './',
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
  },
})

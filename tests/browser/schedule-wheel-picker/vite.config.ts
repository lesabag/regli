// Serves the schedule wheel picker fixture (loopback only). Used by
// tests/browser/schedule-wheel-picker.browser.ts, and for manual WebKit / iOS Simulator runs:
//   npx vite --config tests/browser/schedule-wheel-picker/vite.config.ts
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const fixtureDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(fixtureDir, '../../..')

export default defineConfig({
  root: fixtureDir,
  plugins: [react()],
  envDir: fixtureDir,
  logLevel: 'warn',
  server: {
    host: '127.0.0.1',
    port: 5298,
    strictPort: true,
    fs: { allow: [repoRoot] },
  },
})

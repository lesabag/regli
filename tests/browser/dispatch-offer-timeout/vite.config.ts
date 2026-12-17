// Serves the dispatch offer timeout fixture (loopback only). Used by
// tests/browser/dispatch-offer-timeout.browser.ts.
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
    port: 5299,
    strictPort: true,
    fs: { allow: [repoRoot] },
  },
})

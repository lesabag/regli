// Serves the stale no-provider card fixture (loopback only). Used by
// tests/browser/stale-no-provider.browser.ts. Renders the REAL ClientDashboard + useClientFlow;
// only the backend boundary and two leaf components are substituted:
//   src/services/supabaseClient  -> fakeSupabase.ts  (in-memory walk_requests + Realtime)
//   src/hooks/useClientFlow      -> flowSpy.ts       (re-exports the real hook, exposes it)
//   src/components/SearchingSheet -> searchingSheetSpy.tsx (real sheet, records its props)
//   src/components/MapView       -> mapViewStub.tsx  (no WebGL / tiles)
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

const fixtureDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(fixtureDir, '../../..')
const src = (p: string) => path.join(repoRoot, 'src', p)
const redirects: Record<string, string> = {
  [src('services/supabaseClient.ts')]: path.join(fixtureDir, 'fakeSupabase.ts'),
  [src('hooks/useClientFlow.ts')]: path.join(fixtureDir, 'flowSpy.ts'),
  [src('components/SearchingSheet.tsx')]: path.join(fixtureDir, 'searchingSheetSpy.tsx'),
  [src('components/MapView.tsx')]: path.join(fixtureDir, 'mapViewStub.tsx'),
}

function redirect(): Plugin {
  return {
    name: 'regli-fixture-redirect',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (!importer || importer.startsWith(fixtureDir)) return null
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true })
      const target = resolved && redirects[resolved.id.split('?')[0]]
      return target ?? null
    },
  }
}

export default defineConfig({
  root: fixtureDir,
  plugins: [redirect(), react()],
  envDir: fixtureDir,
  // Placeholder (not a key): Stripe.js only needs a string; no Stripe call is made.
  define: { 'import.meta.env.VITE_STRIPE_PUBLISHABLE_KEY': JSON.stringify('pk_test_fixture_placeholder') },
  logLevel: 'warn',
  server: { host: '127.0.0.1', port: 5297, strictPort: true, fs: { allow: [repoRoot] } },
})

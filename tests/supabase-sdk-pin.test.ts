// Hotfix C0: the four C0 Edge Functions bundle a pinned Supabase SDK, and the Edge tests run
// against exactly that version. A floating specifier (e.g. npm:@supabase/supabase-js@2) would
// resolve whatever is latest at deploy time instead of the tested version.
// Note: this pins the SDK and its own @supabase/* packages only; its transitive npm
// dependencies (ws, @supabase/phoenix, iceberg-js) still resolve by semver range at deploy.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { INSTALLED_SUPABASE_JS } from './helpers/edge-harness.ts'

const APPROVED_SDK = '2.100.0'
const ROOT = path.resolve(import.meta.dirname, '..')
const C0_FUNCTIONS = ['advance-dispatch', 'generate-recurring-bookings', 'run-scheduled-dispatch', 'start-dispatch']

function closure(entry: string): string[] {
  const seen = new Set<string>()
  const todo = [entry]
  while (todo.length) {
    const file = todo.pop()!
    if (seen.has(file)) continue
    seen.add(file)
    const src = readFileSync(file, 'utf8')
    for (const m of src.matchAll(/^\s*(?:import|export)\b[^;'"]*?\bfrom\s*['"](\.{1,2}\/[^'"]+)['"]/gm)) {
      todo.push(path.resolve(path.dirname(file), m[1]))
    }
  }
  return [...seen]
}

test('installed @supabase/supabase-js is the approved, tested pin', () => {
  assert.equal(INSTALLED_SUPABASE_JS, APPROVED_SDK)
})

test('every Supabase SDK import bundled by the C0 functions is pinned to the approved version', () => {
  const found: string[] = []
  for (const fn of C0_FUNCTIONS) {
    for (const file of closure(path.join(ROOT, 'supabase', 'functions', fn, 'index.ts'))) {
      for (const m of readFileSync(file, 'utf8').matchAll(/['"]((?:npm:|https:\/\/esm\.sh\/)@supabase\/supabase-js(?:@[^'"]*)?)['"]/g)) {
        found.push(`${path.relative(ROOT, file)} ${m[1]}`)
        assert.match(m[1], new RegExp(`@${APPROVED_SDK.replace(/\./g, '\\.')}$`), `${path.relative(ROOT, file)} imports ${m[1]}`)
      }
    }
  }
  assert.ok(found.length >= 4, `expected SDK imports in every C0 function, found ${found.length}`)
})

test('the Edge harness refuses a floating SDK specifier (fails closed)', async () => {
  await assert.rejects(import('npm:@supabase/supabase-js@2'), /does not match installed @supabase\/supabase-js/)
  await assert.rejects(import('npm:@supabase/supabase-js@2.120.0'), /does not match installed @supabase\/supabase-js/)
})

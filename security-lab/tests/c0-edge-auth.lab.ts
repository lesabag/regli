// Hotfix C0: the Edge Function caller authentication (supabase/functions/_shared/edgeAuth.ts)
// against the lab's REAL Auth server (GoTrue behind Kong), not a mock.
// Proves that only a genuinely valid service_role credential gets the accepted probe
// response, and that forged / expired / user / anon credentials cannot produce it.
// Runs when REGLI_SECURITY_LAB_C0 is set; independent of the database migration state.

import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import test from 'node:test'
import { resolveEdgeCaller, type EdgeAuthDeps } from '../../supabase/functions/_shared/edgeAuth.ts'
import { API, http, lab as getLab, type Lab } from './_guard.ts'

const PASSWORD = 'LocalOnly-Test-Pass-123!'
const PROBE = '/auth/v1/admin/users/00000000-0000-0000-0000-000000000000'
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url')

function sign(claims: Record<string, unknown>, secret: string, alg = 'HS256'): string {
  const h = b64({ alg, typ: 'JWT' })
  const p = b64(claims)
  const sig = alg === 'none' ? '' : createHmac('sha256', secret).update(`${h}.${p}`).digest('base64url')
  return `${h}.${p}.${sig}`
}
const claimsOf = (jwt: string) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString()) as Record<string, unknown>

// fetch restricted to the lab API origin; everything else fails the test.
const labOnlyFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  assert.equal(url.origin, API, `edgeAuth tried to reach ${url.origin}`)
  return fetch(url, init)
}) as typeof fetch

async function rawProbe(token: string): Promise<{ status: number; code: unknown }> {
  const res = await fetch(new URL(API + PROBE), { headers: { apikey: token, Authorization: `Bearer ${token}` }, redirect: 'error' })
  const body = (await res.json().catch(() => null)) as { error_code?: unknown } | null
  return { status: res.status, code: body?.error_code ?? null }
}

test('Hotfix C0 edgeAuth against real local Auth', async (t) => {
  if (!process.env.REGLI_SECURITY_LAB_C0) { t.skip('C0 suite not enabled (set REGLI_SECURITY_LAB_C0=before|after)'); return }
  const lab = await getLab(t)
  if (!lab) return
  const L: Lab = lab
  const now = Math.floor(Date.now() / 1000)
  const svcClaims = claimsOf(L.service)
  assert.equal(svcClaims.role, 'service_role')

  // The runtime-injected key differs from the cron credential in production; model that.
  const deps: EdgeAuthDeps = { supabaseUrl: API, anonKey: L.anon, runtimeServiceKey: 'lab-runtime-key-not-the-cron-jwt', fetch: labOnlyFetch }
  const callerFor = (token: string) => resolveEdgeCaller(new Request(`${API}/functions/v1/x`, { headers: { Authorization: `Bearer ${token}` } }), deps)

  const r = await http(L, 'POST', '/auth/v1/signup', { body: { email: `edgeauth.${Date.now()}@lab.invalid`, password: PASSWORD } })
  assert.equal(r.status, 200)
  const user = r.json as { access_token: string; user: { id: string } }
  const userClaims = claimsOf(user.access_token)

  const tokens: Array<{ id: string; label: string; token: string; expect: 'internal' | 'user' | 'anonymous' }> = [
    { id: 'E1', label: 'legacy service_role JWT (valid, not equal to runtime key)', token: L.service, expect: 'internal' },
    { id: 'E2', label: 'second valid service_role JWT (different iat)', token: sign({ ...svcClaims, iat: now - 60 }, L.jwtSecret), expect: 'internal' },
    { id: 'E3', label: 'service_role JWT signed with the wrong secret', token: sign(svcClaims, 'not-the-lab-secret-' + now), expect: 'anonymous' },
    { id: 'E4', label: 'service_role JWT alg=none', token: sign(svcClaims, '', 'none'), expect: 'anonymous' },
    { id: 'E5', label: 'expired service_role JWT (correct secret)', token: sign({ ...svcClaims, iat: now - 7200, exp: now - 3600 }, L.jwtSecret), expect: 'anonymous' },
    { id: 'E6', label: 'service_role claim with tampered payload, original signature', token: `${L.service.split('.')[0]}.${b64({ ...svcClaims, role: 'service_role', exp: now + 999999 })}.${L.service.split('.')[2]}`, expect: 'anonymous' },
    { id: 'E7', label: 'anon key', token: L.anon, expect: 'anonymous' },
    { id: 'E8', label: 'valid user access token', token: user.access_token, expect: 'user' },
    { id: 'E9', label: 'user token re-signed as service_role with the wrong secret', token: sign({ ...userClaims, role: 'service_role' }, 'wrong-' + now), expect: 'anonymous' },
    { id: 'E10', label: 'expired user token (correct secret)', token: sign({ ...userClaims, exp: now - 60 }, L.jwtSecret), expect: 'anonymous' },
    { id: 'E11', label: 'garbage bearer', token: 'not-a-jwt', expect: 'anonymous' },
  ]

  for (const c of tokens) {
    await t.test(`${c.id} ${c.label} -> ${c.expect}`, async () => {
      const caller = await callerFor(c.token)
      assert.equal(caller.kind, c.expect, JSON.stringify(caller))
      if (c.expect === 'user') assert.equal((caller as { userId: string }).userId, user.user.id)
      if (c.expect === 'internal') assert.equal((caller as { via: string }).via, 'verified_service_role_jwt')
    })
  }

  await t.test('only valid service_role credentials get 404 user_not_found from the real probe endpoint', async () => {
    const observed: string[] = []
    for (const c of tokens) {
      if (c.token === 'not-a-jwt') continue
      const p = await rawProbe(c.token)
      observed.push(`${c.id}=${p.status}/${p.code}`)
      const accepted = p.status === 404 && p.code === 'user_not_found'
      assert.equal(accepted, c.expect === 'internal', `${c.id} probe answered ${p.status}/${String(p.code)}`)
    }
    t.diagnostic(observed.join(' '))
  })

  await t.test('signed-out user session is no longer accepted', async () => {
    const s = await http(L, 'POST', '/auth/v1/signup', { body: { email: `edgeauth.logout.${Date.now()}@lab.invalid`, password: PASSWORD } })
    const tok = (s.json as { access_token: string }).access_token
    assert.equal((await callerFor(tok)).kind, 'user')
    const out = await http(L, 'POST', '/auth/v1/logout', { token: tok })
    assert.ok(out.status === 204 || out.status === 200, `logout http=${out.status}`)
    assert.equal((await callerFor(tok)).kind, 'anonymous')
  })
})

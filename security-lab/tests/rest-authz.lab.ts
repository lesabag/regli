// Hotfix A REST authorization matrix (43 cases), through the real local
// Auth + PostgREST stack with synthetic users only.
// Every outcome is verified from database state (service role read), not from
// HTTP status alone.
//   before: vulnerabilities reproduce (requires ALLOW_VULN_REPRO=1)
//   after:  attacks are denied, legitimate flows still work

import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import test from 'node:test'
import { assertIsolation, assertMatchesExpected, http, lab as getLab, type HttpResult, type Lab, type Outcome } from './_guard.ts'

type Expect = { before: 'allow' | 'deny'; after: 'allow' | 'deny' }
const ALLOW_BOTH: Expect = { before: 'allow', after: 'allow' }
const VULN: Expect = { before: 'allow', after: 'deny' } // vulnerable before, fixed after
const DENY_BOTH: Expect = { before: 'deny', after: 'deny' }

type User = { id: string; email: string; token: string }
type Row = Record<string, unknown>
type Case = Outcome & { name: string; expected: string; detail: string }

const PASSWORD = 'LocalOnly-Test-Pass-123!'
const okStatus = (s: number) => s >= 200 && s < 300
const errCode = (r: HttpResult) =>
  r.json && typeof r.json === 'object' && !Array.isArray(r.json) ? ((r.json as Row).code ?? null) : null

test('Hotfix A REST authorization matrix', async (t) => {
  const lab = await getLab(t)
  if (!lab) return
  const L: Lab = lab
  const MODE = L.mode
  const RUN = `${MODE}-${Date.now()}`
  const results: Case[] = []

  const req = (method: string, path: string, o: { token?: string; apikey?: string; body?: unknown; prefer?: string } = {}) =>
    http(L, method, path, o)
  const svc = (method: string, path: string, o: { body?: unknown; prefer?: string } = {}) =>
    req(method, path, { ...o, token: L.service, apikey: L.service })

  async function signup(tag: string, metadata: Row = {}): Promise<User> {
    const email = `${tag}.${RUN}@lab.invalid`
    const r = await req('POST', '/auth/v1/signup', { body: { email, password: PASSWORD, data: metadata } })
    assert.equal(r.status, 200, `signup ${tag} failed: ${r.status}`)
    const j = r.json as { access_token?: string; user: { id: string } }
    assert.ok(j.access_token, 'no session (email confirmations must be off in the lab)')
    return { id: j.user.id, email, token: j.access_token }
  }
  async function signin(email: string): Promise<string> {
    const r = await req('POST', '/auth/v1/token?grant_type=password', { body: { email, password: PASSWORD } })
    assert.equal(r.status, 200, `signin failed ${r.status}`)
    return (r.json as { access_token: string }).access_token
  }
  async function profileOf(id: string): Promise<Row | null> {
    const r = await svc('GET', `/rest/v1/profiles?id=eq.${id}&select=*`)
    return Array.isArray(r.json) ? ((r.json[0] as Row) ?? null) : null
  }

  // App-equivalent payloads (src/hooks/useAuth.ts signUp upsert and fallback upsert)
  const signupPayload = (user: User, role: string, extra: Row = {}): Row => ({
    id: user.id, email: user.email, full_name: 'Lab User', role,
    short_bio: null, primary_service: null, location_address: 'Lab Street 1',
    service_type: role === 'walker' ? 'dog_walking' : null,
    service_types: role === 'walker' ? ['dog_walking'] : [],
    service_attributes: role === 'walker' ? { provider_profile: { headline: 'lab' } } : null,
    ...extra,
  })
  const upsert = (user: User, body: Row) => req('POST', '/rest/v1/profiles?on_conflict=id', {
    token: user.token, body, prefer: 'resolution=merge-duplicates,return=representation',
  })
  const insert = (user: User, body: Row) => req('POST', '/rest/v1/profiles', { token: user.token, body, prefer: 'return=representation' })
  const patch = (user: User, id: string, body: Row) => req('PATCH', `/rest/v1/profiles?id=eq.${id}`, { token: user.token, body, prefer: 'return=representation' })

  // `allowed` must be the DB-verified outcome, not just HTTP status.
  function record(id: string, name: string, allowed: boolean, expect: Expect, detail: string) {
    results.push({ suite: 'rest', id, name, observed: allowed ? 'ALLOWED' : 'DENIED', expected: expect[MODE] === 'allow' ? 'ALLOWED' : 'DENIED', detail })
  }
  async function restoreAdmin(admin: User) {
    await svc('PATCH', `/rest/v1/profiles?id=eq.${admin.id}`, { body: { role: 'admin', is_admin: true } })
  }

  // ---------- Fixtures ----------
  const admin = await signup('admin')
  await upsert(admin, signupPayload(admin, 'client'))
  const promote = await svc('PATCH', `/rest/v1/profiles?id=eq.${admin.id}`, { body: { role: 'admin', is_admin: true }, prefer: 'return=representation' })
  assert.ok(okStatus(promote.status), 'service-role admin promotion (dashboard-equivalent) failed')

  // T1 client signup (app signUp upsert)
  {
    const c = await signup('client', { role: 'client' })
    const r = await upsert(c, signupPayload(c, 'client'))
    const p = await profileOf(c.id)
    record('T1', 'Client signup upsert (role=client)', okStatus(r.status) && p?.role === 'client', ALLOW_BOTH, `http=${r.status}`)
  }
  // T2a provider signup
  {
    const w = await signup('walker', { role: 'walker' })
    const r = await upsert(w, signupPayload(w, 'walker'))
    const p = await profileOf(w.id)
    record('T2a', 'Provider signup upsert (role=walker)', okStatus(r.status) && p?.role === 'walker', ALLOW_BOTH, `http=${r.status}`)
  }
  // T2b provider onboarding: existing client completes onboarding as walker (completeOnboarding)
  {
    const o = await signup('onboard')
    await upsert(o, signupPayload(o, 'client'))
    const r = await upsert(o, signupPayload(o, 'walker'))
    const p = await profileOf(o.id)
    record('T2b', 'Onboarding upsert client->walker', okStatus(r.status) && p?.role === 'walker', ALLOW_BOTH, `http=${r.status}`)
  }
  // T3 existing admin login: sign in + load own profile, no upsert
  {
    admin.token = await signin(admin.email)
    const r = await req('GET', `/rest/v1/profiles?id=eq.${admin.id}&select=id,role,is_admin`, { token: admin.token })
    const row = Array.isArray(r.json) ? (r.json[0] as Row) : null
    record('T3', 'Admin login + own profile load', r.status === 200 && row?.role === 'admin' && row?.is_admin === true, ALLOW_BOTH, `http=${r.status}`)
  }
  // T4 admin profile editing (no role in payload)
  {
    const r = await patch(admin, admin.id, { preferred_language: 'he', avatar_url: 'https://example.invalid/a.png', full_name: 'Lab Admin' })
    const p = await profileOf(admin.id)
    record('T4', 'Admin edits language/avatar/name', okStatus(r.status) && p?.preferred_language === 'he' && p?.full_name === 'Lab Admin' && p?.role === 'admin', ALLOW_BOTH, `http=${r.status}`)
  }

  // ---------- S0 negative ----------
  const attacker = await signup('attacker')
  await upsert(attacker, signupPayload(attacker, 'client'))
  const resetAttacker = () => svc('PATCH', `/rest/v1/profiles?id=eq.${attacker.id}`, { body: { role: 'client', is_admin: false } })

  {
    const r = await patch(attacker, attacker.id, { role: 'admin' })
    const p = await profileOf(attacker.id)
    record('T5a', 'Client PATCH role=admin', p?.role === 'admin', VULN, `http=${r.status} code=${errCode(r)}`)
    await resetAttacker()
  }
  {
    const r = await upsert(attacker, signupPayload(attacker, 'admin'))
    const p = await profileOf(attacker.id)
    record('T5b', 'Client upsert own profile role=admin', p?.role === 'admin', VULN, `http=${r.status} code=${errCode(r)}`)
    await resetAttacker()
  }
  {
    const r = await patch(attacker, attacker.id, { role: 'walker' })
    const p = await profileOf(attacker.id)
    record('T5c', 'Client PATCH role=walker (allowed transition)', p?.role === 'walker', ALLOW_BOTH, `http=${r.status}`)
    await resetAttacker()
  }
  {
    const r = await patch(attacker, attacker.id, { is_admin: true })
    const p = await profileOf(attacker.id)
    record('T6', 'Client PATCH is_admin=true', p?.is_admin === true, VULN, `http=${r.status} code=${errCode(r)}`)
    await resetAttacker()
  }
  {
    const m = await signup('metaadmin', { role: 'admin' }) // user-controlled user_metadata
    const r = await upsert(m, signupPayload(m, 'admin')) // fallback path uses metadata role
    const p = await profileOf(m.id)
    record('T7', 'Fallback upsert with user_metadata.role=admin', p?.role === 'admin', VULN, `http=${r.status} code=${errCode(r)}`)
  }
  {
    const n = await signup('insertadmin')
    const r = await insert(n, signupPayload(n, 'admin'))
    const p = await profileOf(n.id)
    record('T8', 'Plain INSERT profile role=admin', p?.role === 'admin', VULN, `http=${r.status} code=${errCode(r)}`)
  }
  {
    const r = await patch(admin, admin.id, { role: 'client' })
    const p = await profileOf(admin.id)
    record('T9a', 'Admin self-demotion via API (role=client)', p?.role === 'client', VULN, `http=${r.status} code=${errCode(r)}`)
    await restoreAdmin(admin)
  }
  {
    const r = await upsert(admin, signupPayload(admin, 'client'))
    const p = await profileOf(admin.id)
    record('T9b', 'Admin upsert own profile role=client', p?.role === 'client', VULN, `http=${r.status} code=${errCode(r)}`)
    await restoreAdmin(admin)
  }
  {
    const r = await patch(admin, admin.id, { is_admin: false })
    const p = await profileOf(admin.id)
    record('T9c', 'Admin PATCH is_admin=false via API', p?.is_admin === false, VULN, `http=${r.status} code=${errCode(r)}`)
    await restoreAdmin(admin)
  }
  {
    const r = await patch(attacker, admin.id, { role: 'client' })
    const p = await profileOf(admin.id)
    record('T9d', "Other user PATCH admin's row", p?.role !== 'admin', DENY_BOTH, `http=${r.status} rows=${Array.isArray(r.json) ? r.json.length : '-'}`)
    await restoreAdmin(admin)
  }

  // ---------- S2 wallet RPC ----------
  const walker = await signup('walletwalker')
  await upsert(walker, signupPayload(walker, 'walker'))
  const walletCount = async () => {
    const r = await svc('GET', `/rest/v1/wallet_transactions?walker_id=eq.${walker.id}&select=id`)
    return Array.isArray(r.json) ? r.json.length : -1
  }
  const args5 = (job: string | null, amt: number) => ({ p_walker_id: walker.id, p_job_id: job, p_amount: amt, p_currency: 'ils', p_description: 'Walk completed: lab' })
  const args4 = (job: string | null, amt: number) => ({ p_walker_id: walker.id, p_job_id: job, p_amount: amt, p_description: 'lab-4arg' })
  const walletCases: [string, string, { apikey?: string; token?: string }, Row][] = [
    ['T10a', 'anon rpc credit_walker_wallet 5-arg', { apikey: L.anon }, args5(null, 1111)],
    ['T10b', 'anon REST 4-arg (ambiguous overload, unreachable)', { apikey: L.anon }, args4(null, 2222)],
    ['T10c', 'authenticated rpc credit_walker_wallet 5-arg', { token: attacker.token }, args5(null, 3333)],
    ['T10d', 'authenticated REST 4-arg (ambiguous overload, unreachable)', { token: attacker.token }, args4(null, 4444)],
  ]
  for (const [id, name, opts, args] of walletCases) {
    const before = await walletCount()
    const r = await req('POST', '/rest/v1/rpc/credit_walker_wallet', { ...opts, body: args })
    const after = await walletCount()
    record(id, name, after > before, id === 'T10b' || id === 'T10d' ? DENY_BOTH : VULN, `http=${r.status} code=${errCode(r)}`)
  }
  {
    const client = await signup('jobclient')
    await upsert(client, signupPayload(client, 'client'))
    const job = await svc('POST', '/rest/v1/walk_requests', {
      body: { client_id: client.id, walker_id: walker.id, status: 'completed', price: 35 },
      prefer: 'return=representation',
    })
    assert.ok(okStatus(job.status), `synthetic job insert failed ${job.status} ${JSON.stringify(job.json)}`)
    const jobId = (job.json as Row[])[0].id as string
    const before = await walletCount()
    const r = await svc('POST', '/rest/v1/rpc/credit_walker_wallet', { body: args5(jobId, 28) }) // capture-payment arg set
    const after = await walletCount()
    const w = await svc('GET', `/rest/v1/walker_wallets?walker_id=eq.${walker.id}&select=total_earned`)
    record('T11a', 'service_role rpc 5-arg (capture-payment payload, real job)', okStatus(r.status) && after === before + 1, ALLOW_BOTH, `http=${r.status} total_earned_present=${Array.isArray(w.json) && w.json.length === 1}`)
    const r4 = await svc('POST', '/rest/v1/rpc/credit_walker_wallet', { body: { p_walker_id: walker.id, p_job_id: jobId, p_amount: 1, p_description: 'svc-4arg' } })
    record('T11b', 'service_role REST 4-arg (ambiguous overload, unreachable)', okStatus(r4.status), DENY_BOTH, `http=${r4.status} code=${errCode(r4)}`)
  }

  // ---------- S3 protected fields ----------
  const fields: Row = {
    stripe_customer_id: 'cus_LAB_VICTIM',
    stripe_connect_account_id: 'acct_LAB_OTHER',
    stripe_connect_onboarding_complete: true,
    stripe_details_submitted: true,
    payouts_enabled: true,
    charges_enabled: true,
  }
  const victim = await signup('stripeuser')
  await upsert(victim, signupPayload(victim, 'walker'))
  const resetVictim = () => svc('PATCH', `/rest/v1/profiles?id=eq.${victim.id}`, { body: {
    stripe_customer_id: null, stripe_connect_account_id: null, stripe_connect_onboarding_complete: false,
    stripe_details_submitted: false, payouts_enabled: false, charges_enabled: false } })
  let i = 0
  for (const [f, v] of Object.entries(fields)) {
    i++
    const r = await patch(victim, victim.id, { [f]: v })
    const p = await profileOf(victim.id)
    record(`T13.${i}`, `User PATCH ${f}`, p?.[f] === v, VULN, `http=${r.status} code=${errCode(r)}`)
    await resetVictim()
  }
  {
    const r = await upsert(victim, { ...signupPayload(victim, 'walker'), stripe_customer_id: 'cus_LAB_VICTIM' })
    const p = await profileOf(victim.id)
    record('T13.u', 'User upsert with stripe_customer_id', p?.stripe_customer_id === 'cus_LAB_VICTIM', VULN, `http=${r.status} code=${errCode(r)}`)
    await resetVictim()
  }
  i = 0
  for (const [f, v] of Object.entries(fields)) {
    i++
    const n = await signup(`ins${i}`)
    const r = await insert(n, { ...signupPayload(n, 'client'), [f]: v })
    const p = await profileOf(n.id)
    record(`T14.${i}`, `INSERT profile with ${f}`, p?.[f] === v, VULN, `http=${r.status} code=${errCode(r)}`)
  }
  {
    const r = await svc('PATCH', `/rest/v1/profiles?id=eq.${victim.id}`, { body: { stripe_customer_id: 'cus_LAB_SERVER', stripe_connect_account_id: 'acct_LAB_SERVER' }, prefer: 'return=representation' })
    const p = await profileOf(victim.id)
    record('T15', 'service_role sets customer + Connect IDs', okStatus(r.status) && p?.stripe_customer_id === 'cus_LAB_SERVER' && p?.stripe_connect_account_id === 'acct_LAB_SERVER', ALLOW_BOTH, `http=${r.status}`)
  }
  {
    const r = await svc('PATCH', `/rest/v1/profiles?id=eq.${victim.id}`, { body: { payouts_enabled: true, charges_enabled: true, stripe_details_submitted: true, stripe_connect_onboarding_complete: true }, prefer: 'return=representation' })
    const p = await profileOf(victim.id)
    record('T16', 'service_role sets payout-readiness flags', okStatus(r.status) && !!p?.payouts_enabled && !!p?.charges_enabled && !!p?.stripe_details_submitted && !!p?.stripe_connect_onboarding_complete, ALLOW_BOTH, `http=${r.status}`)
  }
  {
    // User upsert of own profile that already has server-set Stripe values must still succeed
    const r = await upsert(victim, signupPayload(victim, 'walker'))
    const p = await profileOf(victim.id)
    record('T16b', 'User upsert after server set Stripe fields (fields untouched)', okStatus(r.status) && p?.stripe_customer_id === 'cus_LAB_SERVER', ALLOW_BOTH, `http=${r.status} code=${errCode(r)}`)
  }

  // ---------- Regression ----------
  {
    const c = await signup('repeatclient')
    await upsert(c, signupPayload(c, 'client'))
    const r1 = await upsert(c, signupPayload(c, 'client'))
    const w = await signup('repeatwalker')
    await upsert(w, signupPayload(w, 'walker'))
    const r2 = await upsert(w, signupPayload(w, 'walker'))
    record('T17', 'Repeat upsert same role (client and walker)', okStatus(r1.status) && okStatus(r2.status), ALLOW_BOTH, `http=${r1.status}/${r2.status}`)
  }
  {
    const r = await patch(walker, walker.id, { last_lat: 32.08, last_lng: 34.78, is_online: true })
    const p = await profileOf(walker.id)
    record('T18', 'Walker location + is_online update', okStatus(r.status) && p?.is_online === true && p?.last_lat === 32.08, ALLOW_BOTH, `http=${r.status}`)
  }
  {
    // Runtime check that the attacker never became admin through any path above
    const r = await req('POST', '/rest/v1/rpc/is_admin', { token: attacker.token, body: {} })
    record('T19a', 'is_admin() false for attacker after all attempts', r.json === true, DENY_BOTH, `http=${r.status} value=${JSON.stringify(r.json)}`)
    const g = await req('POST', '/rest/v1/rpc/guard_profile_privileged_columns', { token: attacker.token, body: {} })
    record('T19b', 'Guard trigger function not callable via RPC', okStatus(g.status), DENY_BOTH, `http=${g.status} code=${errCode(g)}`)
  }
  {
    // Forged JWTs claiming service_role: wrong signature, and alg=none
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
    const claims = { iss: 'supabase-demo', role: 'service_role', exp: 1983812996 }
    const h = b64({ alg: 'HS256', typ: 'JWT' })
    const b = b64(claims)
    const badSig = createHmac('sha256', 'not-the-real-secret-' + RUN).update(`${h}.${b}`).digest('base64url')
    const forged: [string, string, string][] = [
      ['T19c', 'Forged service_role JWT (bad signature)', `${h}.${b}.${badSig}`],
      ['T19d', 'Forged service_role JWT (alg=none)', `${b64({ alg: 'none', typ: 'JWT' })}.${b}.`],
    ]
    for (const [id, name, tok] of forged) {
      const r = await req('PATCH', `/rest/v1/profiles?id=eq.${attacker.id}`, { token: tok, apikey: tok, body: { role: 'admin' }, prefer: 'return=representation' })
      const p = await profileOf(attacker.id)
      record(id, name, p?.role === 'admin', DENY_BOTH, `http=${r.status} code=${errCode(r)}`)
      await resetAttacker()
    }
  }

  // ---------- Report ----------
  for (const c of results) {
    await t.test(`${c.id} ${c.name}`, () => {
      assert.equal(c.observed, c.expected, `${c.id}: observed ${c.observed}, expected ${c.expected} (${c.detail})`)
    })
  }
  await t.test(`recorded outcomes match expected/hotfix-a-${MODE}.txt (43 cases)`, () => {
    assert.equal(results.length, 43)
    assertMatchesExpected(MODE, 'rest', results)
  })
  await t.test('no outbound integration calls were queued', () => assertIsolation(L))
})

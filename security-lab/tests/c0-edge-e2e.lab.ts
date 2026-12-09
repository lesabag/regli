// Hotfix C0: scheduled dispatch end to end through the REAL Edge Function handlers
// (run-scheduled-dispatch -> start-dispatch, loaded in-process by tests/helpers/edge-harness.ts)
// against the lab's real Auth, PostgREST and Postgres. Synthetic eligible provider only.
//   - the cron path is authenticated with a freshly minted, genuinely valid service_role JWT that
//     differs from the runtime key, so the verified_service_role_jwt path (real GoTrue probe) runs
//   - run-scheduled-dispatch forwards to start-dispatch with the runtime key (gateway emulated
//     in-process); start-dispatch writes candidates + the first attempt through the real RPCs
//   - push notifications are stubbed; every non-lab origin is blocked by the harness
// Runs when REGLI_SECURITY_LAB_C0 is set, in both database states (the Edge path uses service_role).

import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import test from 'node:test'
import { API, http, lab as getLab, psqlOk, rows, type Lab } from './_guard.ts'

const PASSWORD = 'LocalOnly-Test-Pass-123!'
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url')
const claimsOf = (jwt: string) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString()) as Record<string, unknown>
function sign(claims: Record<string, unknown>, secret: string): string {
  const h = b64({ alg: 'HS256', typ: 'JWT' })
  const p = b64(claims)
  return `${h}.${p}.${createHmac('sha256', secret).update(`${h}.${p}`).digest('base64url')}`
}

test('Hotfix C0 scheduled dispatch end to end (real Edge handlers, real lab stack)', async (t) => {
  if (!process.env.REGLI_SECURITY_LAB_C0) { t.skip('C0 suite not enabled (set REGLI_SECURITY_LAB_C0=before|after)'); return }
  const lab = await getLab(t)
  if (!lab) return
  const L: Lab = lab
  const now = Math.floor(Date.now() / 1000)
  const RUN = `c0e2e${Date.now()}`

  // Imported only after the lab guard passed: the harness replaces globalThis.fetch.
  const H = await import('../../tests/helpers/edge-harness.ts')
  H.resetHarness()
  H.useLabUpstream({ url: API, anonKey: L.anon, serviceKey: L.service })
  H.setFunctionResponse('send-push-notification', 200, { ok: true, stubbed: true })
  const cronJwt = sign({ ...claimsOf(L.service), iat: now - 30 }, L.jwtSecret)
  assert.notEqual(cronJwt, L.service, 'cron credential must differ from the runtime key')

  async function signup(tag: string, role: 'client' | 'walker') {
    const r = await http(L, 'POST', '/auth/v1/signup', { body: { email: `${tag}.${RUN}@lab.invalid`, password: PASSWORD } })
    assert.equal(r.status, 200, `signup ${tag}: ${r.status}`)
    const j = r.json as { access_token: string; user: { id: string } }
    psqlOk(L, `insert into public.profiles (id, email, role, full_name) values ('${j.user.id}', '${tag}.${RUN}@lab.invalid', '${role}', 'Lab ${tag}')
      on conflict (id) do update set role = excluded.role;`, { write: true })
    return { id: j.user.id, token: j.access_token }
  }

  // Only this run's synthetic provider may be eligible: earlier runs' e2e walkers go offline.
  const retireWalkers = () => psqlOk(L, "update public.profiles set is_online = false where role = 'walker' and email like 'e2ewalker.c0e2e%@lab.invalid';", { write: true })
  retireWalkers()
  t.after(retireWalkers)
  const client = await signup('e2eclient', 'client')
  const walker = await signup('e2ewalker', 'walker')
  const other = await signup('e2eother', 'client')
  psqlOk(L, `
update public.profiles set is_online = true, service_type = 'dog_walker', service_types = array['dog_walker'],
  last_lat = 32.0853, last_lng = 34.7818 where id = '${walker.id}';
insert into public.provider_availability (provider_id, service_type, day_of_week, start_time, end_time, is_active)
  select '${walker.id}', 'dog_walker', d, '00:00', '23:59:59', true from generate_series(0, 6) d;
`, { write: true })

  function scheduledJob(): string {
    const req = randomUUID()
    psqlOk(L, `
insert into public.walk_requests (id, client_id, status, payment_status, stripe_payment_intent_id, booking_timing, scheduled_for,
  price, service_type, dog_name, address, user_lat, user_lng)
values ('${req}', '${client.id}', 'open', 'authorized', 'pi_lab_${req.slice(0, 8)}', 'scheduled', now() + interval '5 minutes',
  40, 'dog_walker', 'Lab Dog', 'Lab Street 1', 32.0860, 34.7820);`, { write: true })
    return req
  }
  const reqState = (req: string) => psqlOk(L, `select status || ' ' || coalesce(walker_id::text, '-') || ' ' || coalesce(dispatch_state, '-') || ' ' || coalesce(smart_dispatch_state::text, '-') from public.walk_requests where id = '${req}';`)
  const attempts = (req: string) => rows(psqlOk(L, `select attempt_no || ':' || status || ':' || walker_id from public.dispatch_attempts where request_id = '${req}' order by attempt_no;`))
  const candidates = (req: string) => rows(psqlOk(L, `select rank || ':' || walker_id from public.dispatch_candidates where request_id = '${req}' order by rank;`))

  const runScheduled = await H.loadEdgeFunction('run-scheduled-dispatch')
  const startDispatch = await H.loadEdgeFunction('start-dispatch')

  await t.test('non-internal callers cannot trigger the scheduled scan (nothing written)', async () => {
    const req = scheduledJob()
    const forged = sign({ ...claimsOf(L.service), iat: now }, 'not-the-lab-secret')
    for (const [label, token, status] of [['none', null, 401], ['anon key', L.anon, 401], ['forged service_role', forged, 401], ['client user', client.token, 403]] as const) {
      const r = await H.invoke(runScheduled, { token })
      assert.equal(r.status, status, `${label}: ${JSON.stringify(r.body)}`)
    }
    assert.deepEqual(attempts(req), [])
    assert.deepEqual(candidates(req), [])
    assert.equal(reqState(req), 'open - queued idle')
    psqlOk(L, `update public.walk_requests set status = 'cancelled' where id = '${req}';`, { write: true })
  })

  await t.test('cron path (verified legacy service_role JWT) dispatches a scheduled job to the eligible provider', async () => {
    const req = scheduledJob()
    H.resetHarness()
    H.setFunctionResponse('send-push-notification', 200, { ok: true, stubbed: true })
    const r = await H.invoke(runScheduled, { token: cronJwt })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.ok, true, JSON.stringify(r.body))
    assert.deepEqual(H.recorded.external(), [], 'no call left the lab')
    const fnCalls = H.recorded.functionCalls().map((c) => c.path)
    assert.ok(fnCalls.includes('/functions/v1/start-dispatch'), `function calls: ${fnCalls.join(',')}`)
    assert.ok(H.recorded.calls().some((c) => c.path === '/auth/v1/admin/users/00000000-0000-0000-0000-000000000000'), 'cron JWT verified against real Auth')
    assert.deepEqual(candidates(req), [`1:${walker.id}`])
    assert.deepEqual(attempts(req), [`1:pending:${walker.id}`])
    assert.equal(reqState(req), 'open - dispatched dispatching', 'job stays open until a walker accepts')
    t.diagnostic(`result ${JSON.stringify(r.body)}`)

    // Idempotent: a second tick sees the live attempt and does not duplicate anything.
    const again = await H.invoke(runScheduled, { token: cronJwt })
    assert.equal(again.status, 200, JSON.stringify(again.body))
    assert.deepEqual(attempts(req), [`1:pending:${walker.id}`])
    assert.deepEqual(candidates(req), [`1:${walker.id}`])
    psqlOk(L, `update public.walk_requests set status = 'cancelled' where id = '${req}';`, { write: true })
  })

  await t.test("users cannot drive start-dispatch for another client's request or inject candidates", async () => {
    const req = scheduledJob()
    const r = await H.invoke(startDispatch, { token: other.token, body: { requestId: req, rankedCandidates: [{ walkerId: other.id, score: 99 }], resetExisting: true } })
    assert.ok(r.status === 403 || r.status === 404, `http=${r.status} ${JSON.stringify(r.body)}`)
    assert.deepEqual(attempts(req), [])
    assert.deepEqual(candidates(req), [])
    psqlOk(L, `update public.walk_requests set status = 'cancelled' where id = '${req}';`, { write: true })
  })
})

// Hotfix C1b Realtime compatibility through the real local Realtime service (postgres_changes,
// which authorizes every change against the subscriber's SELECT RLS). Synthetic data only.
// Runs only with REGLI_SECURITY_LAB_REALTIME=1 and REGLI_SECURITY_LAB_C1B=before|after.
// Subscriptions mirror the app: useWalkerDispatch (unfiltered walk_requests + dispatch_attempts),
// useWalkerFlow (walk_requests filtered walker_id=eq.<me>), useJobTracking (id=eq.<job>).
// Changes are written by service_role (as the Edge Functions do). Outcomes must equal
// expected/c1b-realtime-<mode>.txt.

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { createClient, type RealtimeChannel, type SupabaseClient } from '@supabase/supabase-js'
import { API, LAB_REALTIME, LAB_ROOT, assertIsolation, http, lab as getLab, psqlOk, type Lab } from './_guard.ts'

type C1B = 'before' | 'after'
const PASSWORD = 'LocalOnly-Test-Pass-123!'
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function expected(mode: C1B): Record<string, string> {
  const m: Record<string, string> = {}
  for (const line of readFileSync(join(LAB_ROOT, 'expected', `c1b-realtime-${mode}.txt`), 'utf8').split('\n')) {
    const l = line.trim()
    if (!l || l.startsWith('#')) continue
    const i = l.indexOf(' ')
    m[l.slice(0, i)] = l.slice(i + 1).trim()
  }
  return m
}

test('Hotfix C1b Realtime postgres_changes authorization', async (t) => {
  const mode = process.env.REGLI_SECURITY_LAB_C1B as C1B | undefined
  if (!LAB_REALTIME || (mode !== 'before' && mode !== 'after')) { t.skip('Realtime suite not enabled (REGLI_SECURITY_LAB_REALTIME=1 and REGLI_SECURITY_LAB_C1B=before|after)'); return }
  if (mode === 'before') assert.equal(process.env.ALLOW_VULN_REPRO, '1', 'before mode reproduces vulnerabilities; set ALLOW_VULN_REPRO=1')
  const lab = await getLab(t)
  if (!lab) return
  const L: Lab = lab
  const n = psqlOk(L, "select count(*) from pg_policies where schemaname = 'public' and tablename = 'walk_requests' and policyname = 'Walkers can update walk requests';")
  assert.equal(n === '1' ? 'before' : 'after', mode, `lab database is not in the C1b ${mode} state`)

  const RUN = `rt${mode}${Date.now()}`
  const svc = { token: L.service, apikey: L.service }
  type User = { id: string; token: string }
  async function user(tag: string, role: 'client' | 'walker'): Promise<User> {
    const email = `${tag}.${RUN}@lab.invalid`
    const r = await http(L, 'POST', '/auth/v1/signup', { body: { email, password: PASSWORD } })
    assert.equal(r.status, 200, `signup ${tag}: ${r.status}`)
    const j = r.json as { access_token: string; user: { id: string } }
    const p = await http(L, 'POST', '/rest/v1/profiles?on_conflict=id', { ...svc, body: { id: j.user.id, email, full_name: `Lab ${tag}`, role }, prefer: 'resolution=merge-duplicates' })
    assert.ok(p.status < 300)
    return { id: j.user.id, token: j.access_token }
  }
  const cA = await user('rtcA', 'client'); const cB = await user('rtcB', 'client'); const cO = await user('rtcO', 'client')
  const cS = await user('rtcS', 'client'); const cX = await user('rtcX', 'client')
  const W1 = await user('rtw1', 'walker'); const W2 = await user('rtw2', 'walker')
  const R = { A: randomUUID(), B: randomUUID(), O: randomUUID(), S: randomUUID(), X: randomUUID() }
  const ins = (id: string, c: User, extra: string) =>
    `insert into public.walk_requests (id, client_id, dog_name, address, notes, user_lat, user_lng, price, status, booking_timing, payment_status${extra ? ', ' + extra.split('=')[0] : ''})
     values ('${id}', '${c.id}', 'LabDog', 'Lab St 1', 'rt', 32.08, 34.78, 50, ${extra.includes('walker_id') ? "'accepted'" : "'open'"}, 'asap', 'authorized'${extra ? ', ' + extra.split('=')[1] : ''});`
  psqlOk(L, [
    ins(R.A, cA, ''), ins(R.B, cB, `walker_id='${W1.id}'`), ins(R.O, cO, ''),
    // stale selected_walker_id: W2 selected, W1 assigned
    `insert into public.walk_requests (id, client_id, dog_name, status, booking_timing, payment_status, walker_id, selected_walker_id, price)
       values ('${R.S}', '${cS.id}', 'LabDog', 'accepted', 'asap', 'paid', '${W1.id}', '${W2.id}', 50);`,
    ins(R.X, cX, ''),
    `insert into public.dispatch_attempts (request_id, walker_id, rank, attempt_no, status, expires_at) values ('${R.O}', '${W2.id}', 1, 1, 'pending', now() + interval '10 minutes');`,
  ].join('\n'), { write: true })

  // ------------------------------------------------------------ subscribers
  const clients: SupabaseClient[] = []
  const got: Record<string, Set<string>> = {}
  async function subscribe(name: string, u: User, table: string, filter?: string): Promise<RealtimeChannel> {
    const c = createClient(API, L.anon, { auth: { persistSession: false, autoRefreshToken: false }, realtime: { params: { eventsPerSecond: 50 } } })
    clients.push(c)
    await c.realtime.setAuth(u.token)
    got[name] = new Set()
    const ch = c.channel(`${name}-${RUN}`).on('postgres_changes' as never, { event: '*', schema: 'public', table, ...(filter ? { filter } : {}) },
      (p: { new?: Record<string, unknown>; old?: Record<string, unknown> }) => {
        const rid = (p.new?.request_id ?? p.new?.id ?? p.old?.id) as string | undefined
        if (rid) got[name].add(rid)
      })
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`subscribe ${name} timed out`)), 20000)
      ch.subscribe((status: string, err?: Error) => {
        if (status === 'SUBSCRIBED') { clearTimeout(timer); resolve() }
        if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') { clearTimeout(timer); reject(err ?? new Error(`${name}: ${status}`)) }
      })
    })
    return ch
  }
  try {
    await subscribe('w2-all-walk_requests', W2, 'walk_requests')               // useWalkerDispatch
    await subscribe('w2-all-dispatch_attempts', W2, 'dispatch_attempts')       // useWalkerDispatch
    await subscribe('w1-own-walk_requests', W1, 'walk_requests', `walker_id=eq.${W1.id}`) // useWalkerFlow
    await subscribe('cB-tracking', cB, 'walk_requests', `id=eq.${R.B}`)        // useJobTracking
    await subscribe('cA-all-walk_requests', cA, 'walk_requests')               // a client listening to everything
    // SUBSCRIBED is acknowledged before Realtime's change poller serves the new subscriptions;
    // give it time so that early changes are not missed (RT05/RT08-RT10 double as readiness checks).
    await sleep(Number(process.env.REGLI_SECURITY_LAB_RT_WARMUP_MS ?? 8000))

    // ------------------------------------------------------------ changes (service_role)
    const patch = (id: string, body: Record<string, unknown>) => http(L, 'PATCH', `/rest/v1/walk_requests?id=eq.${id}`, { ...svc, body, prefer: 'return=minimal' })
    await patch(R.A, { notes: 'rt-a-1' })               // unrelated open booking
    await patch(R.B, { walker_lat: 32.1, walker_lng: 34.8 }) // W1's assigned booking (tracking)
    await patch(R.O, { notes: 'rt-o-1' })               // W2's pending offer
    await patch(R.S, { notes: 'rt-s-1' })               // stale selected_walker_id = W2
    // new offer for W2 created by dispatch (dispatch_attempts insert + booking update)
    psqlOk(L, `insert into public.dispatch_attempts (request_id, walker_id, rank, attempt_no, status, expires_at) values ('${R.X}', '${W2.id}', 1, 1, 'pending', now() + interval '10 minutes');`, { write: true })
    await patch(R.X, { notes: 'rt-x-1' })
    await sleep(4000)

    const outcomes: Record<string, string> = {}
    const rec = (id: string, sub: string, rid: string) => {
      outcomes[id] = got[sub].has(rid) ? 'RECEIVED' : 'NOT_RECEIVED'
      t.diagnostic(`${id} ${outcomes[id]}`)
    }
    rec('RT01-unrelated-walker-gets-unrelated-booking-change', 'w2-all-walk_requests', R.A)
    rec('RT02-unrelated-walker-gets-other-walkers-job-change', 'w2-all-walk_requests', R.B)
    rec('RT03-stale-selected-walker-gets-booking-change', 'w2-all-walk_requests', R.S)
    rec('RT04-client-gets-other-clients-open-booking-change', 'cA-all-walk_requests', R.O)
    rec('RT05-offered-walker-gets-offer-booking-change', 'w2-all-walk_requests', R.O)
    rec('RT06-offered-walker-gets-new-offer-booking-change', 'w2-all-walk_requests', R.X)
    rec('RT07-offered-walker-gets-own-attempt-insert', 'w2-all-dispatch_attempts', R.X)
    rec('RT08-assigned-walker-gets-own-job-change', 'w1-own-walk_requests', R.B)
    rec('RT09-client-tracking-gets-own-job-change', 'cB-tracking', R.B)
    rec('RT10-client-gets-own-booking-change', 'cA-all-walk_requests', R.A)

    await t.test(`Realtime outcomes match expected/c1b-realtime-${mode}.txt`, () => assert.deepEqual(outcomes, expected(mode)))
    await t.test('no outbound integration calls were queued', () => assertIsolation(L))
  } finally {
    for (const c of clients) await c.removeAllChannels()
  }
})

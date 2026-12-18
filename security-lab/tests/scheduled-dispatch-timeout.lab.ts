// Scheduled dispatch response window (run-scheduled-dispatch DISPATCH_TIMEOUT_SECONDS) through the
// REAL Edge Function handlers (run-scheduled-dispatch -> start-dispatch, accept-dispatch,
// decline-dispatch, loaded in-process by tests/helpers/edge-harness.ts) against the lab's real Auth,
// PostgREST, Postgres and pg_cron, in the production database state (2026121701 + 2026121702: cron
// job 33 'advance-dispatch' every 5 seconds). Synthetic users and bookings only; push stubbed; every
// non-lab origin blocked.
//
//   REGLI_SECURITY_LAB_SCHED=20   the patched function (expected/scheduled-dispatch-timeout-20.txt)
//   REGLI_SECURITY_LAB_SCHED=60   the deployed v58 sources (EDGE_HARNESS_FUNCTIONS_DIR), proving the
//                                 suite detects the window (expected/scheduled-dispatch-timeout-60.txt)
//
// The cron 29 tick is the test calling run-scheduled-dispatch with a valid service_role JWT (the
// lab has no cron 29). Everything after the first offer is server-driven: no client or provider app
// is involved unless a scenario says so (both apps closed).
// Requires: no other open scheduled booking and no other online walker in the lab (asserted).

import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { API, LAB_ROOT, http, lab as getLab, psql, psqlOk, rows, type Lab } from './_guard.ts'

const PASSWORD = 'LocalOnly-Test-Pass-123!'
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url')
const claimsOf = (jwt: string) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString()) as Record<string, unknown>
function sign(claims: Record<string, unknown>, secret: string): string {
  const h = b64({ alg: 'HS256', typ: 'JWT' })
  const p = b64(claims)
  return `${h}.${p}.${createHmac('sha256', secret).update(`${h}.${p}`).digest('base64url')}`
}
function expected(window: string): Record<string, string> {
  const m: Record<string, string> = {}
  for (const line of readFileSync(join(LAB_ROOT, 'expected', `scheduled-dispatch-timeout-${window}.txt`), 'utf8').split('\n')) {
    const l = line.trim()
    if (!l || l.startsWith('#')) continue
    const i = l.indexOf(' ')
    m[l.slice(0, i)] = l.slice(i + 1).trim()
  }
  return m
}

test('Scheduled dispatch response window (real Edge handlers, cron 33 every 5 s)', async (t) => {
  const W = process.env.REGLI_SECURITY_LAB_SCHED
  if (W !== '20' && W !== '60') { t.skip('scheduled timeout suite not enabled (REGLI_SECURITY_LAB_SCHED=20|60)'); return }
  const FIRST = Number(W)
  const lab = await getLab(t)
  if (!lab) return
  const L: Lab = lab

  const sqlw = (s: string) => psqlOk(L, s, { write: true })
  const one = (s: string) => { const r = rows(psqlOk(L, s)).filter((x) => x.startsWith('ROW:')); return r.length ? r[0].slice(4) : 'NONE' }
  const outcomes: Record<string, string> = {}
  const record = (id: string, o: string, d = '') => { assert.equal(outcomes[id], undefined, `duplicate ${id}`); outcomes[id] = o; t.diagnostic(`${id} ${o}${d ? ` (${d})` : ''}`) }

  // ------------------------------------------------------------------ production database state
  assert.equal(psqlOk(L, "select md5(pg_get_functiondef('public.accept_dispatch_attempt(uuid,uuid,uuid)'::regprocedure));"), 'f3654f3d799581bcc56edd17b79e3fe7', 'lab is not in the 2026121701 state')
  const JOB = "select 'ROW:' || jobid || '|' || schedule || '|' || md5(command) || '|' || username || '|' || active from cron.job where jobname = 'advance-dispatch';"
  const job0 = one(JOB)
  assert.equal(job0, '33|5 seconds|73037ef453edc5996abaf99c5f41751a|postgres|true', 'lab cron job 33 is not the production job')
  assert.equal(psqlOk(L, "select count(*) from pg_trigger where tgrelid = 'public.walk_requests'::regclass and tgname = 'zzz_walk_requests_guard_ownership' and tgenabled = 'O';"), '1', 'C1b guard')
  assert.equal(one("select 'ROW:' || count(*) from public.walk_requests where booking_timing = 'scheduled' and status = 'open';"), '0', 'another open scheduled booking would be dispatched by the tick')
  const deadlocks0 = one("select 'ROW:' || deadlocks from pg_stat_database where datname = 'postgres';")
  const since = one("select 'ROW:' || now();")

  // ------------------------------------------------------------------ harness (after the lab guard)
  const H = await import('../../tests/helpers/edge-harness.ts')
  H.resetHarness()
  H.useLabUpstream({ url: API, anonKey: L.anon, serviceKey: L.service })
  H.setFunctionResponse('send-push-notification', 200, { ok: true, stubbed: true })
  const now = Math.floor(Date.now() / 1000)
  const cronJwt = sign({ ...claimsOf(L.service), iat: now - 30 }, L.jwtSecret)
  assert.notEqual(cronJwt, L.service)
  const runScheduled = await H.loadEdgeFunction('run-scheduled-dispatch')
  const startDispatch = await H.loadEdgeFunction('start-dispatch')
  const accept = await H.loadEdgeFunction('accept-dispatch')
  const decline = await H.loadEdgeFunction('decline-dispatch')

  // ------------------------------------------------------------------ synthetic users
  const RUN = `sched${W}x${Date.now()}`
  type User = { id: string; token: string }
  async function signup(tag: string, role: 'client' | 'walker'): Promise<User> {
    const email = `${tag}.${RUN}@lab.invalid`
    const r = await http(L, 'POST', '/auth/v1/signup', { body: { email, password: PASSWORD } })
    assert.equal(r.status, 200, `signup ${tag}: ${r.status}`)
    const j = r.json as { access_token: string; user: { id: string } }
    sqlw(`insert into public.profiles (id, email, role, full_name) values ('${j.user.id}', '${email}', '${role}', 'Lab ${tag}')
      on conflict (id) do update set role = excluded.role;`)
    return { id: j.user.id, token: j.access_token }
  }
  const W1 = await signup('sw1', 'walker')
  const W2 = await signup('sw2', 'walker')
  const W3 = await signup('sw3', 'walker')
  const WN: Record<string, string> = { [W1.id]: 'W1', [W2.id]: 'W2', [W3.id]: 'W3' }
  // Eligible: online dog walkers, available all week, at increasing distance from the booking.
  sqlw(`${[W1, W2, W3].map((w, i) => `update public.profiles set is_online = true, service_type = 'dog_walker', service_types = array['dog_walker'],
  last_lat = ${(32.0853 + i * 0.01).toFixed(4)}, last_lng = 34.7818 where id = '${w.id}';
insert into public.provider_availability (provider_id, service_type, day_of_week, start_time, end_time, is_active)
  select '${w.id}', 'dog_walker', d, '00:00', '23:59:59', true from generate_series(0, 6) d;`).join('\n')}`)
  const offline = () => sqlw(`update public.profiles set is_online = false where id in ('${W1.id}', '${W2.id}', '${W3.id}');`)
  t.after(offline)
  assert.equal(one(`select 'ROW:' || count(*) from public.profiles where role = 'walker' and is_online and id not in ('${W1.id}', '${W2.id}', '${W3.id}');`), '0', 'another online walker would be ranked')

  // One active booking per client: a fresh session-less client per booking.
  const newClient = (): string => {
    const id = randomUUID()
    sqlw(`insert into auth.users (id, email, aud, role) values ('${id}', 'sc${id.slice(0, 8)}.${RUN}@lab.invalid', 'authenticated', 'authenticated');
insert into public.profiles (id, email, role, full_name) values ('${id}', 'sc${id.slice(0, 8)}.${RUN}@lab.invalid', 'client', 'Lab client') on conflict (id) do update set role = excluded.role;`)
    return id
  }
  const booking = (timing: 'scheduled' | 'asap', inMinutes = 10): string => {
    const rid = randomUUID()
    sqlw(`insert into public.walk_requests (id, client_id, status, payment_status, stripe_payment_intent_id, booking_timing, scheduled_for,
  price, service_type, dog_name, address, user_lat, user_lng)
values ('${rid}', '${newClient()}', 'open', 'authorized', 'pi_lab_${rid.slice(0, 8)}', '${timing}', ${timing === 'scheduled' ? `now() + interval '${inMinutes} minutes'` : 'null'},
  40, 'dog_walker', 'Lab Dog', 'Lab Street 1', 32.0850, 34.7818);`)
    return rid
  }
  const attempts = (rid: string) => rows(psqlOk(L, `select attempt_no || ':' || status || ':' || walker_id from public.dispatch_attempts where request_id = '${rid}' order by attempt_no;`))
    .map((r) => { const [n, s, w] = r.split(':'); return `${n}:${s}:${WN[w] ?? '?'}` }).join(',') || '-'
  const candidates = (rid: string) => rows(psqlOk(L, `select rank || ':' || walker_id from public.dispatch_candidates where request_id = '${rid}' order by rank;`))
    .map((r) => { const [n, w] = r.split(':'); return `${n}:${WN[w] ?? '?'}` }).join(',') || '-'
  const req = (rid: string) => one(`select 'ROW:' || status || ':' || coalesce(walker_id::text, '-') || ':' || coalesce(dispatch_state, '-') || ':' || coalesce(smart_dispatch_state::text, '-') from public.walk_requests where id = '${rid}';`)
    .replace(W1.id, 'W1').replace(W2.id, 'W2').replace(W3.id, 'W3')
  const attemptId = (rid: string, no: number) => one(`select 'ROW:' || id from public.dispatch_attempts where request_id = '${rid}' and attempt_no = ${no};`)
  const windowS = (rid: string, no: number) => Number(one(`select 'ROW:' || round(extract(epoch from (expires_at - created_at))) from public.dispatch_attempts where request_id = '${rid}' and attempt_no = ${no};`))
  const gapS = (rid: string, no: number) => Number(one(`select 'ROW:' || round(extract(epoch from (b.created_at - a.created_at))::numeric, 1) from public.dispatch_attempts a
    join public.dispatch_attempts b on b.request_id = a.request_id and b.attempt_no = a.attempt_no + 1 where a.request_id = '${rid}' and a.attempt_no = ${no};`))
  const pendingMax = (rid: string) => Number(one(`select 'ROW:' || count(*) from public.dispatch_attempts where request_id = '${rid}' and status = 'pending';`))
  const startedTimeout = (rid: string) => one(`select 'ROW:' || coalesce(string_agg(payload->>'timeout_seconds', ',' order by created_at), '-') from public.dispatch_events where request_id = '${rid}' and event_type = 'scheduled_dispatch_started';`)
  const offersSeen = (u: User, rid: string) => rows(psql(L, `begin; set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"${u.id}","role":"authenticated"}', true);
select 'ROW:' || count(*) from public.active_dispatch_offers where request_id = '${rid}';
rollback;`, { write: true }).stdout).find((l) => l.startsWith('ROW:'))?.slice(4) ?? '?'
  const close = (rid: string) => sqlw(`update public.walk_requests set status = 'cancelled' where id = '${rid}' and status = 'open';`)
  const tick = async () => {
    const r = await H.invoke(runScheduled, { token: cronJwt })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    return r.body as { ok: boolean; scanned: number; eligible?: number; started: number }
  }
  // Polls a condition while checking that the booking never has 2+ pending attempts.
  let duplicates = 0
  const waitFor = async (rid: string, pred: () => boolean, ms: number) => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      if (pendingMax(rid) > 1) duplicates++
      if (pred()) return true
      await sleep(250)
    }
    return pred()
  }
  const gapLabel = (g: number, base: number) => g >= base && g <= base + 6 ? `AFTER_${base}_TO_${base + 5}S` : `OTHER(${g} s)`

  // ================================================================== S: first offer, lead time, ranking, both apps closed
  await t.test('S scheduled offers time out on the server with both apps closed', async () => {
    const far = booking('scheduled', 20)     // outside the 15-minute lead window
    const r = booking('scheduled', 10)
    const res = await tick()
    record('S01-lead-window-15-min', attempts(far) === '-' && candidates(far) === '-' && req(far) === 'open:-:queued:idle' ? 'OUTSIDE_NOT_DISPATCHED' : `OTHER(${req(far)} ${attempts(far)})`)
    record('S02-ranking-and-first-offer', candidates(r) === '1:W1,2:W2,3:W3' && attempts(r) === '1:pending:W1' && req(r) === 'open:-:dispatched:dispatching'
      ? 'RANKED_W1_W2_W3_OFFERED_W1' : `OTHER(${candidates(r)} ${attempts(r)} ${req(r)})`, `tick started=${res.started}`)
    record('S03-first-offer-server-window', windowS(r, 1) === FIRST ? `SERVER_${FIRST}S` : `OTHER(${windowS(r, 1)})`)
    record('S04-logged-timeout', startedTimeout(r) === String(FIRST) ? `TIMEOUT_SECONDS_${FIRST}` : `OTHER(${startedTimeout(r)})`)
    record('S05-provider-sees-offer', offersSeen(W1, r) === '1' && offersSeen(W2, r) === '0' ? 'W1_ONLY' : `OTHER(W1=${offersSeen(W1, r)} W2=${offersSeen(W2, r)})`)
    // A second cron tick during the live offer changes nothing (idempotent).
    const a1 = attemptId(r, 1)
    await tick()
    record('S06-tick-during-live-offer', attempts(r) === '1:pending:W1' && attemptId(r, 1) === a1 && candidates(r) === '1:W1,2:W2,3:W3' ? 'NO_CHANGE' : `OTHER(${attempts(r)})`)
    // Server-driven from here: cron 33 sweeps the expired offer and offers the next candidate.
    const ok2 = await waitFor(r, () => attempts(r) === '1:expired:W1,2:pending:W2', (FIRST + 15) * 1000)
    record('S07-next-provider-after-first-offer', ok2 ? gapLabel(gapS(r, 1), FIRST) : `OTHER(${attempts(r)})`, `${gapS(r, 1)} s`)
    record('S08-subsequent-offer-server-window', windowS(r, 2) === 20 ? 'SERVER_20S' : `OTHER(${windowS(r, 2)})`)
    record('S09-expired-provider-loses-offer', offersSeen(W1, r) === '0' && offersSeen(W2, r) === '1' ? 'W2_ONLY' : `OTHER(W1=${offersSeen(W1, r)} W2=${offersSeen(W2, r)})`)
    const ok3 = await waitFor(r, () => attempts(r) === '1:expired:W1,2:expired:W2,3:pending:W3', 35_000)
    record('S10-next-provider-after-subsequent-offer', ok3 ? gapLabel(gapS(r, 2), 20) : `OTHER(${attempts(r)})`, `${gapS(r, 2)} s`)
    const okX = await waitFor(r, () => req(r) === 'open:-:queued:exhausted' || req(r).endsWith(':exhausted'), 35_000)
    record('S11-candidates-exhausted', okX && attempts(r) === '1:expired:W1,2:expired:W2,3:expired:W3' && req(r).startsWith('open:-:') ? 'EXHAUSTED_OPEN_UNASSIGNED' : `OTHER(${req(r)} ${attempts(r)})`, req(r))
    await tick()
    record('S12-tick-after-exhaustion', attempts(r) === '1:expired:W1,2:expired:W2,3:expired:W3' && req(r).endsWith(':exhausted') ? 'SKIPPED' : `OTHER(${req(r)} ${attempts(r)})`)
    record('S13-far-booking-still-queued', attempts(far) === '-' && req(far) === 'open:-:queued:idle' ? 'NOT_DISPATCHED' : `OTHER(${req(far)})`)
    close(r); close(far)
  })

  // ================================================================== D: provider actions on the first scheduled offer
  await t.test('D decline / accept / cancel on the first scheduled offer (real handlers)', async () => {
    // Explicit decline while live: next provider immediately.
    let r = booking('scheduled')
    await tick()
    const t0 = Date.now()
    const d = await H.invoke(decline, { token: W1.token, body: { requestId: r, attemptId: attemptId(r, 1), timeoutSeconds: 20 } })
    record('D01-explicit-decline-advances', d.status === 200 && attempts(r) === '1:rejected:W1,2:pending:W2' && Date.now() - t0 < 5000 ? 'ADVANCED_IMMEDIATELY' : `OTHER(${d.status} ${attempts(r)})`)
    record('D02-next-offer-window-after-decline', windowS(r, 2) === 20 ? 'SERVER_20S' : `OTHER(${windowS(r, 2)})`)
    close(r)

    // Accept before expiry.
    r = booking('scheduled')
    await tick()
    const ok = await H.invoke(accept, { token: W1.token, body: { requestId: r, attemptId: attemptId(r, 1) } })
    record('D03-accept-before-expiry', ok.status === 200 && req(r).startsWith('accepted:W1') && attempts(r) === '1:accepted:W1' ? 'ACCEPTED' : `OTHER(${ok.status} ${req(r)} ${attempts(r)})`)
    await tick()
    record('D04-tick-after-acceptance', attempts(r) === '1:accepted:W1' && req(r).startsWith('accepted:W1') ? 'NO_CHANGE' : `OTHER(${req(r)} ${attempts(r)})`)
    sqlw(`update public.walk_requests set status = 'cancelled' where id = '${r}';`)

    // Accept after expiry (old app without the device-side guard): refused, no assignment.
    r = booking('scheduled')
    await tick()
    const late1 = attemptId(r, 1)
    await sleep(FIRST * 1000 + 500)
    const late = await H.invoke(accept, { token: W1.token, body: { requestId: r, attemptId: late1 } })
    record('D05-accept-after-expiry', late.status === 409 && !req(r).startsWith('accepted') ? 'REFUSED_409' : `OTHER(${late.status} ${req(r)})`)
    close(r)

    // Client cancels during the first offer: the offer disappears, no next provider.
    r = booking('scheduled')
    await tick()
    close(r)
    record('D06-cancel-hides-offer', offersSeen(W1, r) === '0' ? 'HIDDEN' : 'VISIBLE')
    const okC = await waitFor(r, () => attempts(r) === '1:cancelled:W1', (FIRST + 15) * 1000)
    record('D07-cancel-during-dispatch', okC ? 'ATTEMPT_CANCELLED_NO_NEXT_OFFER' : `OTHER(${attempts(r)})`)
    await tick()
    record('D08-tick-after-cancel', attempts(r) === '1:cancelled:W1' && req(r).startsWith('cancelled:-') ? 'SKIPPED' : `OTHER(${req(r)} ${attempts(r)})`)
  })

  // ================================================================== R: cron 29 tick in the expiry -> sweep gap (pre-existing path)
  await t.test('R cron 29 tick after expiry, before the sweep (dead-dispatch recovery path)', async () => {
    // Lab only: pause cron 33 so the gap is deterministic. Same code path in 20 s and 60 s.
    const r = booking('scheduled')
    sqlw("select cron.alter_job(33, active := false);")
    try {
      await tick()
      const a1 = attemptId(r, 1)
      await sleep(FIRST * 1000 + 1000)
      await tick()
      const after = attempts(r)
      record('R01-tick-in-expiry-gap', after === '1:pending:W1' && attemptId(r, 1) !== a1 && candidates(r) === '1:W1,2:W2,3:W3' ? 'RESTARTED_FROM_RANK_1'
        : after === '1:expired:W1,2:pending:W2' ? 'ADVANCED' : `OTHER(${after})`, after)
      record('R02-single-pending-after-gap-tick', pendingMax(r) === 1 ? 'ONE_PENDING' : `OTHER(${pendingMax(r)})`)
    } finally {
      sqlw("select cron.alter_job(33, active := true);")
    }
    assert.equal(one(JOB), job0, 'lab cron job 33 restored')
    close(r)
  })

  // ================================================================== A: ASAP regression (create-payment-intent -> start-dispatch)
  await t.test('A ASAP dispatch unchanged (20 s, server-driven)', async () => {
    const r = booking('asap')
    const s = await H.invoke(startDispatch, { token: L.service, body: { requestId: r, rankedCandidates: [], shouldRankServerSide: true, resetExisting: true } })
    record('A01-asap-first-offer', s.status === 200 && attempts(r) === '1:pending:W1' && windowS(r, 1) === 20 ? 'SERVER_20S' : `OTHER(${s.status} ${attempts(r)} ${windowS(r, 1)})`)
    const ok = await waitFor(r, () => attempts(r) === '1:expired:W1,2:pending:W2', 35_000)
    record('A02-asap-next-provider', ok ? gapLabel(gapS(r, 1), 20) : `OTHER(${attempts(r)})`, `${gapS(r, 1)} s`)
    record('A03-asap-subsequent-window', windowS(r, 2) === 20 ? 'SERVER_20S' : `OTHER(${windowS(r, 2)})`)
    close(r)
  })

  await t.test('invariants and outcomes', () => {
    record('I01-no-duplicate-pending', duplicates === 0 ? 'NONE' : `FOUND(${duplicates})`)
    record('I02-no-deadlocks', one("select 'ROW:' || deadlocks from pg_stat_database where datname = 'postgres';") === deadlocks0 ? 'NONE' : 'DETECTED')
    record('I03-no-advance-failures', one(`select 'ROW:' || count(*) from public.dispatch_events where event_type = 'dispatch_timeout_advance_failed' and created_at >= '${since}';`) === '0' ? 'NONE' : 'FOUND')
    record('I04-cron-job-33-unchanged', one(JOB) === job0 ? 'UNCHANGED' : `CHANGED(${one(JOB)})`)
    assert.deepEqual(H.recorded.external(), [], 'no call left the lab')
    const exp = expected(W)
    assert.deepEqual(Object.keys(outcomes).sort(), Object.keys(exp).sort(), 'outcome ids')
    for (const [id, o] of Object.entries(exp)) assert.equal(outcomes[id], o, id)
  })
})

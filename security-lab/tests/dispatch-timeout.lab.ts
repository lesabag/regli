// Dispatch timeout reliability (synthetic data only). Runs with REGLI_SECURITY_LAB_DTR=<mode>:
//   before  production state (C1b applied, migrations 2026121701/02 not applied); needs ALLOW_VULN_REPRO=1
//   locks   2026121701 applied (lock ordering / stale-attempt safety), no cron job in the lab
//   cron    2026121701 + 2026121702 applied, cron job 'advance-dispatch' seeded exactly as in
//           production and switched to '5 seconds' by the real migration runner; pg_cron runs it
// D = deterministic dispatch writer cases, S = concurrent stress (real functions, synchronized
// start), E = server-authoritative expiry through the real pg_cron job with no app involvement,
// H = real Edge Function handlers (decline-dispatch / accept-dispatch, loaded in-process),
// P = performance / backlog, R = Realtime delivery (only with REGLI_SECURITY_LAB_REALTIME=1).
// D and S cases run in 'before' and 'locks' (no cron interference); E/H/P/R run in 'cron'.
// Outcomes must equal expected/dispatch-timeout-<mode>.txt ('*' = observed, not asserted:
// race outcomes of the unfixed code are probabilistic).

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import {
  API, DB_CONTAINER, LAB_REALTIME, LAB_ROOT, assertContainers, assertIsolation, http, identityPrelude,
  lab as getLab, psql, psqlOk, rows, scrubbedEnv, type Lab,
} from './_guard.ts'

type DTR = 'before' | 'locks' | 'cron'
const PASSWORD = 'LocalOnly-Test-Pass-123!'
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function expected(mode: DTR): Record<string, string> {
  const m: Record<string, string> = {}
  for (const line of readFileSync(join(LAB_ROOT, 'expected', `dispatch-timeout-${mode}.txt`), 'utf8').split('\n')) {
    const l = line.trim()
    if (!l || l.startsWith('#')) continue
    const i = l.indexOf(' ')
    m[l.slice(0, i)] = l.slice(i + 1).trim()
  }
  return m
}

// Asynchronous psql session (identity-checked write session), for real concurrency.
type Session = { code: number; stdout: string; stderr: string; ms: number }
function psqlAsync(L: Lab, sql: string): Promise<Session> {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const p = spawn('docker', ['exec', '-i', DB_CONTAINER, 'psql', '-X', '-U', 'postgres', '-d', 'postgres',
      '-v', 'ON_ERROR_STOP=1', '-At', '-F', ' | '], { env: scrubbedEnv() })
    let stdout = ''
    let stderr = ''
    p.stdout.on('data', (d) => { stdout += d })
    p.stderr.on('data', (d) => { stderr += d })
    p.on('error', reject)
    p.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr, ms: Date.now() - started }))
    p.stdin.end(identityPrelude(L.nonce) + sql)
  })
}

test('Dispatch timeout reliability (lock ordering, stale attempts, server-authoritative expiry)', async (t) => {
  const mode = process.env.REGLI_SECURITY_LAB_DTR as DTR | undefined
  if (mode !== 'before' && mode !== 'locks' && mode !== 'cron') { t.skip('dispatch timeout suite not enabled (REGLI_SECURITY_LAB_DTR=before|locks|cron)'); return }
  if (mode === 'before') assert.equal(process.env.ALLOW_VULN_REPRO, '1', 'before mode reproduces defects; set ALLOW_VULN_REPRO=1')
  const lab = await getLab(t)
  if (!lab) return
  const L: Lab = lab

  // ------------------------------------------------------------------ state check
  const fnMd5 = (sig: string) => psqlOk(L, `select md5(pg_get_functiondef('public.${sig}'::regprocedure));`)
  const accMd5 = fnMd5('accept_dispatch_attempt(uuid,uuid,uuid)')
  const cronJob = psqlOk(L, "select coalesce((select schedule from cron.job where jobname = 'advance-dispatch'), 'none');")
  const observedState = accMd5 === 'b0b682b1743894ef71f96d2adbb6112c' && cronJob === 'none' ? 'before'
    : accMd5 === 'f3654f3d799581bcc56edd17b79e3fe7' && cronJob === 'none' ? 'locks'
      : accMd5 === 'f3654f3d799581bcc56edd17b79e3fe7' && cronJob === '5 seconds' ? 'cron' : `mixed(${accMd5},${cronJob})`
  assert.equal(observedState, mode, `lab database is not in the ${mode} state`)
  // C1b containment must be intact in every mode.
  assert.equal(psqlOk(L, "select count(*) from pg_trigger where tgrelid = 'public.walk_requests'::regclass and tgname = 'zzz_walk_requests_guard_ownership' and tgenabled = 'O';"), '1')
  assert.equal(psqlOk(L, "select count(*) from pg_policies where schemaname = 'public' and tablename = 'dispatch_attempts';"), '1', 'dispatch_attempts keeps its single own-row policy')

  const RUN = `dtr${mode}${Date.now()}`
  const outcomes: Record<string, string> = {}
  const record = (id: string, o: string, d = '') => { assert.equal(outcomes[id], undefined, `duplicate ${id}`); outcomes[id] = o; t.diagnostic(`${id} ${o}${d ? ` (${d})` : ''}`) }
  const sqlw = (s: string) => psqlOk(L, s, { write: true })
  const one = (s: string) => { const r = rows(psqlOk(L, s)).filter((x) => x.startsWith('ROW:')); return r.length ? r[0].slice(4) : 'NONE' }

  // ------------------------------------------------------------------ synthetic users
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
  const W1 = await signup('w1', 'walker')
  const W2 = await signup('w2', 'walker')
  const W3 = await signup('w3', 'walker')
  const WN: Record<string, string> = { [W1.id]: 'W1', [W2.id]: 'W2', [W3.id]: 'W3' }
  // Clients without sessions (one active booking per client: idx_walk_requests_one_active_per_client).
  const newClients = (n: number): string[] => {
    const ids = Array.from({ length: n }, () => randomUUID())
    sqlw(`insert into auth.users (id, email, aud, role) values ${ids.map((id) => `('${id}', 'c${id.slice(0, 8)}.${RUN}@lab.invalid', 'authenticated', 'authenticated')`).join(', ')};
insert into public.profiles (id, email, role, full_name) values ${ids.map((id) => `('${id}', 'c${id.slice(0, 8)}.${RUN}@lab.invalid', 'client', 'Lab client')`).join(', ')}
  on conflict (id) do update set role = excluded.role;`)
    return ids
  }

  // Open ASAP (or scheduled) booking, candidates W1..Wn at ranks 1..n, optional attempt #1 for W1.
  type BookingOpts = { walkers?: User[]; attempt?: 'expired' | 'live' | 'none' | { expiresInMs: number }; timing?: 'asap' | 'scheduled'; client?: string }
  function bookingSql(o: BookingOpts = {}): { rid: string; sql: string } {
    const rid = randomUUID()
    const client = o.client ?? newClients(1)[0]
    const walkers = o.walkers ?? [W1, W2]
    const cols: Record<string, string> = {
      id: `'${rid}'`, client_id: `'${client}'`, status: "'open'", payment_status: "'authorized'",
      stripe_payment_intent_id: `'pi_lab_${rid.slice(0, 8)}'`, dog_name: "'LabDog'", address: "'Lab St 1'", price: '50',
      booking_timing: o.timing === 'scheduled' ? "'scheduled'" : "'asap'",
      ...(o.timing === 'scheduled' ? { scheduled_for: "now() + interval '20 minutes'" } : {}),
    }
    let sql = `insert into public.walk_requests (${Object.keys(cols).join(', ')}) values (${Object.values(cols).join(', ')});
insert into public.dispatch_candidates (request_id, walker_id, rank, score) values ${walkers.map((w, i) => `('${rid}', '${w.id}', ${i + 1}, ${100 - i})`).join(', ')};`
    const a = o.attempt ?? 'expired'
    if (a !== 'none') {
      const expires = a === 'expired' ? "now() - interval '2 seconds'" : a === 'live' ? "now() + interval '10 minutes'" : `now() + interval '${a.expiresInMs} milliseconds'`
      sql += `
insert into public.dispatch_attempts (request_id, walker_id, rank, attempt_no, status, expires_at, created_at) values ('${rid}', '${walkers[0].id}', 1, 1, 'pending', ${expires}, now() - interval '20 seconds');
update public.walk_requests set smart_dispatch_state = 'dispatching', smart_dispatch_cursor = 1, dispatch_state = 'dispatched' where id = '${rid}';`
    }
    return { rid, sql }
  }
  const booking = (o: BookingOpts = {}) => { const b = bookingSql(o); sqlw(b.sql); return b.rid }
  const attemptId = (rid: string, no: number) => one(`select 'ROW:' || id from public.dispatch_attempts where request_id = '${rid}' and attempt_no = ${no};`)
  const attempts = (rid: string) => rows(psqlOk(L, `select attempt_no || ':' || status || ':' || walker_id from public.dispatch_attempts where request_id = '${rid}' order by attempt_no;`))
    .map((r) => { const [n, s, w] = r.split(':'); return `${n}:${s}:${WN[w] ?? '?'}` }).join(',') || '-'
  const events = (rid: string) => one(`select 'ROW:' || coalesce(string_agg(event_type, ',' order by created_at, event_type), '-') from public.dispatch_events where request_id = '${rid}';`)
  const req = (rid: string) => one(`select 'ROW:' || status || ':' || coalesce(walker_id::text, '-') || ':' || coalesce(smart_dispatch_state::text, '-') from public.walk_requests where id = '${rid}';`)
    .replace(W1.id, 'W1').replace(W2.id, 'W2').replace(W3.id, 'W3')
  // RPC as the Edge Functions call it (service_role).
  const svcRpc = (call: string) => psql(L, `begin; set local role service_role; select * from public.${call}; commit;`, { write: true })
  const svcRow = (call: string) => { const r = svcRpc(call); return r.code === 0 ? rows(r.stdout).filter((l) => l.includes(' | ')).join(';') : `ERROR ${r.stderr.trim().split('\n')[0]}` }
  const sweep = () => psqlOk(L, 'select request_id || \' | \' || ok || \' | \' || message from public.process_expired_dispatch_attempts(100, 20);', { write: true })
  const asWalker = (u: User, body: string) => psql(L, `begin; set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"${u.id}","role":"authenticated"}', true);
${body}
rollback;`, { write: true })
  const offersSeen = (u: User, rid: string) => rows(asWalker(u, `select 'ROW:' || count(*) from public.active_dispatch_offers where request_id = '${rid}';`).stdout).find((l) => l.startsWith('ROW:'))?.slice(4) ?? '?'
  const bookingSeen = (u: User, rid: string) => rows(asWalker(u, `select 'ROW:' || count(*) from public.walk_requests where id = '${rid}';`).stdout).find((l) => l.startsWith('ROW:'))?.slice(4) ?? '?'
  const close = (...rids: string[]) => sqlw(`update public.walk_requests set status = 'cancelled' where id in (${rids.map((r) => `'${r}'`).join(', ')}) and status = 'open';
update public.dispatch_attempts set status = 'cancelled' where request_id in (${rids.map((r) => `'${r}'`).join(', ')}) and status = 'pending';`)

  // ================================================================== D: deterministic writer cases
  if (mode === 'before' || mode === 'locks') {
    await t.test('D accept validation', () => {
      let r = booking()
      let out = svcRow(`accept_dispatch_attempt('${r}', '${attemptId(r, 1)}', '${W1.id}')`)
      record('D01-accept-expired-pending-attempt', req(r).startsWith('accepted:W1') ? 'ACCEPTED' : 'REJECTED', out)
      close(r)

      r = booking({ attempt: 'live' })
      out = svcRow(`accept_dispatch_attempt('${r}', '${attemptId(r, 1)}', '${W2.id}')`)
      record('D02-rank2-candidate-accepts-rank1-offer', req(r).startsWith('accepted:W2') ? 'ACCEPTED' : 'REJECTED', `${out}; ${attempts(r)}`)
      close(r)

      const r1 = booking({ attempt: 'none' })
      const r2 = booking({ attempt: 'live' })
      out = svcRow(`accept_dispatch_attempt('${r1}', '${attemptId(r2, 1)}', '${W1.id}')`)
      record('D03-accept-with-other-bookings-attempt', req(r1).startsWith('accepted') || attempts(r2) !== '1:pending:W1' ? 'CROSS_BOOKING_WRITE' : 'REJECTED', `${out}; r1=${req(r1)} r2=${attempts(r2)}`)
      close(r1, r2)

      r = booking({ walkers: [W1, W2, W3], attempt: 'live' })
      out = svcRow(`accept_dispatch_attempt('${r}', '${attemptId(r, 1)}', '${W1.id}')`)
      record('D04-offered-walker-accepts-live-offer', req(r) === 'accepted:W1:dispatching' && attempts(r) === '1:accepted:W1' ? 'OK' : 'FAIL', `${out}; ${req(r)} ${attempts(r)}`)

      const rc = booking({ attempt: 'live' })
      sqlw(`update public.walk_requests set status = 'cancelled' where id = '${rc}';`)
      out = svcRow(`accept_dispatch_attempt('${rc}', '${attemptId(rc, 1)}', '${W1.id}')`)
      record('D05-accept-on-cancelled-booking', req(rc).startsWith('cancelled:-') ? 'REJECTED' : 'ACCEPTED', out)
      close(rc)
    })

    await t.test('D decline / stale attempts', () => {
      // Late decline of the expired, not yet swept offer (the C1b QA case, provider path).
      let r = booking()
      let out = svcRow(`decline_dispatch_attempt('${r}', '${attemptId(r, 1)}', '${W1.id}', 20)`)
      const a = attempts(r)
      record('D06-late-decline-of-expired-offer', a === '1:rejected:W1,2:pending:W2' ? 'ADVANCED_AS_DECLINE' : a === '1:expired:W1,2:pending:W2' ? 'ADVANCED_AS_TIMEOUT' : `OTHER(${a})`, out)
      close(r)

      // Stale decline: attempt #1 already advanced by the sweep, #2 live for W2.
      r = booking()
      sweep()
      const before = attempts(r)
      out = svcRow(`decline_dispatch_attempt('${r}', '${attemptId(r, 1)}', '${W1.id}', 20)`)
      record('D07-stale-decline-after-sweep-live-next-offer', attempts(r) === before && before === '1:expired:W1,2:pending:W2' ? 'NO_EFFECT' : `CHANGED(${before} -> ${attempts(r)})`, out)
      close(r)

      // Stale decline: #1 already advanced, #2 expired as well: the stale attempt must not advance.
      r = booking({ walkers: [W1, W2, W3] })
      sweep()
      sqlw(`update public.dispatch_attempts set expires_at = now() - interval '1 second' where request_id = '${r}' and attempt_no = 2;`)
      out = svcRow(`decline_dispatch_attempt('${r}', '${attemptId(r, 1)}', '${W1.id}', 20)`)
      record('D08-stale-decline-advances-booking', attempts(r).includes('3:pending:W3') ? 'ADVANCED_BY_STALE_ATTEMPT' : 'IGNORED', `${out}; ${attempts(r)}`)
      close(r)

      // Decline on a booking the client already cancelled (attempt still pending, unexpired).
      r = booking({ attempt: 'live' })
      sqlw(`update public.walk_requests set status = 'cancelled' where id = '${r}';`)
      out = svcRow(`decline_dispatch_attempt('${r}', '${attemptId(r, 1)}', '${W1.id}', 20)`)
      record('D09-decline-on-cancelled-booking', attempts(r) === '1:pending:W1' ? 'IGNORED' : `ATTEMPT_CHANGED(${attempts(r)})`, out)
      close(r)

      // Decline by a walker who is not the offered candidate.
      r = booking({ attempt: 'live' })
      out = svcRow(`decline_dispatch_attempt('${r}', '${attemptId(r, 1)}', '${W2.id}', 20)`)
      record('D10-decline-by-other-candidate', attempts(r) === '1:pending:W1' ? 'REJECTED' : `CHANGED(${attempts(r)})`, out)
      close(r)

      // Explicit decline of a live offer (unchanged behaviour).
      r = booking({ attempt: 'live' })
      out = svcRow(`decline_dispatch_attempt('${r}', '${attemptId(r, 1)}', '${W1.id}', 20)`)
      record('D11-explicit-decline-live-offer', attempts(r) === '1:rejected:W1,2:pending:W2' ? 'ADVANCED' : `OTHER(${attempts(r)})`, out)
      close(r)
    })

    await t.test('D sweep behaviour', async () => {
      // Cleanup of a cancelled booking's expired attempt; exhaustion; advance logging.
      let r = booking()
      sqlw(`update public.walk_requests set status = 'cancelled' where id = '${r}';`)
      sweep()
      record('D12-sweep-cancels-expired-attempt-of-cancelled-booking', attempts(r) === '1:cancelled:W1' ? 'CANCELLED' : `OTHER(${attempts(r)})`)

      r = booking({ walkers: [W1] })
      sweep()
      record('D13-sweep-exhausts-last-candidate', req(r) === 'open:-:exhausted' && attempts(r) === '1:expired:W1' ? 'EXHAUSTED' : `OTHER(${req(r)} ${attempts(r)})`)
      close(r)

      r = booking()
      sweep()
      record('D14-sweep-advance-is-logged', events(r).includes('dispatch_timeout_advanced') ? 'LOGGED' : 'NOT_LOGGED', events(r))
      close(r)

      // A booking locked by a concurrent writer: the old sweep waits on it, the new one skips it.
      r = booking()
      const holder = psqlAsync(L, `begin; select id from public.walk_requests where id = '${r}' for update; select pg_sleep(3); commit;`)
      await sleep(600)
      const s = await psqlAsync(L, "set statement_timeout = '1500'; select count(*) from public.process_expired_dispatch_attempts(100, 20);")
      record('D15-sweep-vs-locked-booking', s.code !== 0 && /statement timeout/.test(s.stderr) ? 'BLOCKED' : s.code === 0 && s.ms < 1200 && attempts(r) === '1:pending:W1' ? 'SKIPPED' : `OTHER(code=${s.code} ms=${s.ms} ${attempts(r)})`, `${s.ms} ms`)
      await holder
      sweep()
      record('D16-locked-booking-advanced-on-next-run', attempts(r) === '1:expired:W1,2:pending:W2' ? 'ADVANCED' : `OTHER(${attempts(r)})`)
      close(r)
    })

    await t.test('D deadlock: late decline racing the sweep (lab-only delay injection)', async () => {
      // Lab-only instrumentation: a dispatch_attempts AFTER UPDATE trigger that sleeps only in a
      // session that sets regli_lab.delay_ms, so decline_dispatch_attempt pauses right after it
      // updates the attempt (holding whatever it locked so far: the old version holds only the
      // attempt row, the new version also holds the booking) while the sweep runs. Removed in finally.
      sqlw(`create schema if not exists security_lab;
create or replace function security_lab.dtr_delay() returns trigger language plpgsql as $f$
begin perform pg_sleep(current_setting('regli_lab.delay_ms')::int / 1000.0); return new; end $f$;
create trigger zz_security_lab_dtr_delay after update on public.dispatch_attempts for each row
  when (coalesce(current_setting('regli_lab.delay_ms', true), '') <> '') execute function security_lab.dtr_delay();`)
      try {
        const r = booking()
        const aid = attemptId(r, 1)
        const decline = psqlAsync(L, `begin; set local role service_role; set local regli_lab.delay_ms = '2000';
select ok, message from public.decline_dispatch_attempt('${r}', '${aid}', '${W1.id}', 20); commit;`)
        await sleep(700)
        const sw = await psqlAsync(L, `select request_id || ' | ' || message from public.process_expired_dispatch_attempts(100, 20) where request_id = '${r}';`)
        const d = await decline
        const deadlock = /deadlock detected/.test(d.stderr + sw.stdout + sw.stderr)
        const pending = one(`select 'ROW:' || count(*) from public.dispatch_attempts where request_id = '${r}' and status = 'pending';`)
        record('D17-late-decline-vs-sweep', deadlock ? 'DEADLOCK' : pending === '1' ? 'NO_DEADLOCK_ONE_OFFER' : `OTHER(pending=${pending})`,
          `decline rc=${d.code} ${d.ms} ms; sweep ${sw.ms} ms: ${sw.stdout.trim().split('\n').pop()}; ${attempts(r)}`)
        close(r)
      } finally {
        sqlw('drop trigger if exists zz_security_lab_dtr_delay on public.dispatch_attempts; drop function if exists security_lab.dtr_delay();')
      }
      assert.equal(psqlOk(L, "select count(*) from pg_trigger where tgname = 'zz_security_lab_dtr_delay';"), '0')
    })

    await t.test('S concurrent cron / decline / accept / cancel / client advance', async () => {
      const deadlocksBefore = Number(psqlOk(L, "select deadlocks from pg_stat_database where datname = 'postgres';"))
      let errors = 0
      let lateAccepts = 0
      let wrongWalker = 0
      let invariantFailures: string[] = []
      for (let round = 0; round < 3; round++) {
        const n = 12
        const clients = newClients(n)
        const specs = Array.from({ length: n }, (_, i) => bookingSql({ walkers: [W1, W2, W3], client: clients[i], attempt: i % 3 === 2 ? { expiresInMs: 1600 } : 'expired' }))
        sqlw(specs.map((s) => s.sql).join('\n'))
        const rids = specs.map((s) => s.rid)
        const a1 = Object.fromEntries(rids.map((r) => [r, attemptId(r, 1)]))
        assertContainers()
        const barrier = psqlAsync(L, 'select pg_advisory_lock(424242); select pg_sleep(1.5); select pg_advisory_unlock(424242);')
        await sleep(300)
        const gate = 'select pg_advisory_lock_shared(424242); select pg_advisory_unlock_shared(424242);\n'
        const svc = (call: string) => psqlAsync(L, `${gate}begin; set local role service_role; select * from public.${call}; commit;`)
        const jobs: Promise<Session>[] = [
          psqlAsync(L, `${gate}select count(*) from public.process_expired_dispatch_attempts(100, 20);`),
          psqlAsync(L, `${gate}select pg_sleep(0.05); select count(*) from public.process_expired_dispatch_attempts(100, 20);`),
        ]
        rids.forEach((r, i) => {
          jobs.push(svc(`decline_dispatch_attempt('${r}', '${a1[r]}', '${W1.id}', 20)`))
          jobs.push(svc(`accept_dispatch_attempt('${r}', '${a1[r]}', '${W1.id}')`))
          jobs.push(svc(`accept_dispatch_attempt('${r}', '${a1[r]}', '${W2.id}')`))
          jobs.push(svc(`advance_dispatch_request('${r}', 20)`))
          if (i % 4 === 0) jobs.push(psqlAsync(L, `${gate}update public.walk_requests set status = 'cancelled' where id = '${r}' and status = 'open';`))
        })
        const results = await Promise.all(jobs)
        await barrier
        errors += results.filter((s) => s.code !== 0 || /ERROR|deadlock/.test(s.stderr) || /advance failed/.test(s.stdout)).length
        await sleep(1800)
        sweep()
        const ids = rids.map((r) => `'${r}'`).join(', ')
        lateAccepts += Number(psqlOk(L, `select count(*) from public.dispatch_attempts where request_id in (${ids}) and status = 'accepted' and responded_at >= expires_at;`))
        wrongWalker += Number(psqlOk(L, `select count(*) from public.walk_requests wr join public.dispatch_attempts da on da.request_id = wr.id and da.status = 'accepted'
          where wr.id in (${ids}) and (wr.walker_id is distinct from da.walker_id or not exists (select 1 from public.dispatch_candidates dc where dc.request_id = wr.id and dc.walker_id = wr.walker_id and dc.rank = da.attempt_no));`))
        invariantFailures = invariantFailures.concat(rows(psqlOk(L, `
select 'multi-accepted ' || request_id from public.dispatch_attempts where request_id in (${ids}) and status = 'accepted' group by request_id having count(*) > 1
union all select 'accepted-with-pending ' || wr.id from public.walk_requests wr where wr.id in (${ids}) and wr.status = 'accepted'
  and exists (select 1 from public.dispatch_attempts da where da.request_id = wr.id and da.status = 'pending')
union all select 'open-without-progress ' || wr.id from public.walk_requests wr where wr.id in (${ids}) and wr.status = 'open' and wr.walker_id is null
  and coalesce(wr.smart_dispatch_state::text, '') <> 'exhausted'
  and not exists (select 1 from public.dispatch_attempts da where da.request_id = wr.id and da.status = 'pending' and da.expires_at > now())
union all select 'cancelled-offer-visible ' || o.request_id from public.active_dispatch_offers o join public.walk_requests wr on wr.id = o.request_id
  where wr.id in (${ids}) and wr.status <> 'open';`)))
        close(...rids)
      }
      const deadlocks = Number(psqlOk(L, "select deadlocks from pg_stat_database where datname = 'postgres';")) - deadlocksBefore
      record('S01-deadlocks', deadlocks === 0 ? 'NONE' : 'DETECTED', `${deadlocks}`)
      record('S02-session-errors', errors === 0 ? 'NONE' : 'ERRORS', `${errors}`)
      record('S03-accepted-after-expiry', lateAccepts === 0 ? 'NONE' : 'FOUND', `${lateAccepts}`)
      record('S04-assigned-walker-not-offered', wrongWalker === 0 ? 'NONE' : 'FOUND', `${wrongWalker}`)
      record('S05-state-invariants', invariantFailures.length === 0 ? 'OK' : 'VIOLATED', invariantFailures.slice(0, 5).join('; '))
    })
  }

  // ================================================================== M: app versions x database versions
  // Request patterns of the old provider app (TestFlight / web before this branch) and the new one
  // through the real decline-dispatch / accept-dispatch handlers, in every database state
  // (before = production today, locks = 2026121701, cron = 2026121701 + 02).
  await t.test('M mixed app / database versions (real Edge handlers)', async () => {
    const H = await import('../../tests/helpers/edge-harness.ts')
    H.resetHarness()
    H.useLabUpstream({ url: API, anonKey: L.anon, serviceKey: L.service })
    H.setFunctionResponse('send-push-notification', 200, { ok: true, stubbed: true })
    const decline = await H.loadEdgeFunction('decline-dispatch')
    const accept = await H.loadEdgeFunction('accept-dispatch')
    const start = (rid: string, timeout: number) => svcRow(`advance_dispatch_request('${rid}', ${timeout})`)

    // New app: timeout report with the remembered attempt id just after the server expiry.
    // (advance_dispatch_request clamps the timeout to >= 3 s.)
    let r = booking({ attempt: 'none' })
    start(r, 3)
    const a1 = attemptId(r, 1)
    await sleep(3400)
    const d = await H.invoke(decline, { token: W1.token, body: { requestId: r, attemptId: a1, timeoutSeconds: 20 } })
    const a = attempts(r)
    record('M01-new-app-timeout-report-after-expiry', d.status === 200 && a === '1:rejected:W1,2:pending:W2' ? 'ONE_NEXT_OFFER_AS_DECLINE'
      : d.status === 200 && a === '1:expired:W1,2:pending:W2' ? 'ONE_NEXT_OFFER_AS_TIMEOUT' : `OTHER(${d.status} ${a})`)
    close(r)

    // Both apps: scheduled offer (server expiry 60 s) answered/timed out by the provider at 20 s
    // while it is still pending: advances immediately (explicit decline path).
    r = booking({ attempt: 'none', timing: 'scheduled' })
    start(r, 60)
    const s1 = await H.invoke(decline, { token: W1.token, body: { requestId: r, attemptId: attemptId(r, 1), timeoutSeconds: 20 } })
    record('M02-provider-20s-timeout-on-60s-scheduled-offer', s1.status === 200 && attempts(r) === '1:rejected:W1,2:pending:W2' ? 'ADVANCED' : `OTHER(${s1.status} ${attempts(r)})`)
    close(r)

    // Old app (no device-side expiry guard): accept sent after the server expiry.
    r = booking({ attempt: 'none' })
    start(r, 3)
    const a3 = attemptId(r, 1)
    await sleep(3400)
    const late = await H.invoke(accept, { token: W1.token, body: { requestId: r, attemptId: a3 } })
    record('M03-old-app-accept-after-expiry', late.status === 200 && req(r).startsWith('accepted:W1') ? 'ACCEPTED'
      : late.status === 409 && !req(r).startsWith('accepted') ? 'REFUSED_409' : `OTHER(${late.status} ${req(r)})`)
    close(r)

    // Any app: accept well before expiry is unchanged.
    r = booking({ attempt: 'none' })
    start(r, 20)
    const ok = await H.invoke(accept, { token: W1.token, body: { requestId: r, attemptId: attemptId(r, 1) } })
    record('M04-accept-before-expiry', ok.status === 200 && req(r).startsWith('accepted:W1') ? 'OK' : `FAIL(${ok.status} ${req(r)})`)
    close(r)
    assert.deepEqual(H.recorded.external(), [], 'no call left the lab')
  })

  // ================================================================== cron mode: E / H / P / R
  if (mode === 'cron') {
    const waitFor = async (pred: () => boolean, ms: number, step = 200) => {
      const end = Date.now() + ms
      while (Date.now() < end) { if (pred()) return true; await sleep(step) }
      return pred()
    }
    const startOffer = (rid: string, timeout: number) => svcRow(`advance_dispatch_request('${rid}', ${timeout})`)
    const latency = (rid: string, no: number) => Number(one(`select 'ROW:' || round(extract(epoch from (b.created_at - a.expires_at)) * 1000) from public.dispatch_attempts a
      join public.dispatch_attempts b on b.request_id = a.request_id and b.attempt_no = a.attempt_no + 1 where a.request_id = '${rid}' and a.attempt_no = ${no};`))

    await t.test('E cron job state', () => {
      const job = one("select 'ROW:' || schedule || '|' || md5(command) || '|' || username || '|' || database || '|' || active from cron.job where jobname = 'advance-dispatch';")
      record('E01-cron-job', job === '5 seconds|73037ef453edc5996abaf99c5f41751a|postgres|postgres|true' ? 'EVERY_5S_COMMAND_UNCHANGED' : `OTHER(${job})`)
    })

    await t.test('E server-authoritative expiry (no client or provider app involved)', async () => {
      // ASAP, production timeout (20 s): nothing but the database and pg_cron.
      let r = booking({ attempt: 'none' })
      startOffer(r, 20)
      const seen = offersSeen(W1, r)
      const ok = await waitFor(() => attempts(r) === '1:expired:W1,2:pending:W2', 32_000, 250)
      const ms = ok ? latency(r, 1) : NaN
      record('E02-asap-20s-offer-advanced-by-server', ok && ms <= 6500 ? 'ADVANCED_WITHIN_6_5S' : `OTHER(${attempts(r)} ${ms} ms)`, `W1 saw offer=${seen}; next offer ${ms} ms after expiry`)
      record('E03-next-provider-sees-offer', offersSeen(W2, r) === '1' ? 'VISIBLE' : 'NOT_VISIBLE')
      record('E04-expired-provider-loses-booking', offersSeen(W1, r) === '0' && bookingSeen(W1, r) === '0' ? 'HIDDEN' : 'VISIBLE')
      close(r)

      // Scheduled booking (short timeout for speed; same sweep path).
      r = booking({ attempt: 'none', timing: 'scheduled' })
      startOffer(r, 3)
      const okS = await waitFor(() => attempts(r) === '1:expired:W1,2:pending:W2', 15_000, 250)
      record('E05-scheduled-offer-advanced-by-server', okS && latency(r, 1) <= 6500 ? 'ADVANCED_WITHIN_6_5S' : `OTHER(${attempts(r)})`, `${latency(r, 1)} ms`)
      close(r)

      // Every candidate times out: exhausted, nothing pending, no further offers.
      r = booking({ attempt: 'none' })
      startOffer(r, 3)
      const okX = await waitFor(() => req(r) === 'open:-:exhausted', 45_000, 250)
      record('E06-all-candidates-time-out', okX && attempts(r) === '1:expired:W1,2:expired:W2' ? 'EXHAUSTED' : `OTHER(${req(r)} ${attempts(r)})`)
      close(r)

      // Client cancels while the offer is live: the sweep cancels the attempt, no next offer.
      r = booking({ attempt: 'none' })
      startOffer(r, 3)
      sqlw(`update public.walk_requests set status = 'cancelled' where id = '${r}';`)
      const okC = await waitFor(() => attempts(r) === '1:cancelled:W1', 15_000, 250)
      record('E07-cancelled-during-offer', okC ? 'NO_ADVANCE_ATTEMPT_CANCELLED' : `OTHER(${attempts(r)})`)
      record('E08-cancel-not-classified-as-timeout', !events(r).includes('dispatch_timeout_advanced') ? 'OK' : 'MISCLASSIFIED', events(r))
    })

    // Production timeouts with no app open at all: scheduled first offers are created with 60 s
    // (run-scheduled-dispatch -> start-dispatch timeoutSeconds 60; production data: scheduled
    // first 60 s, subsequent 20 s), later offers by the sweep with 20 s (cron command).
    await t.test('T scheduled dispatch timeouts, both apps closed', async () => {
      const r = booking({ attempt: 'none', timing: 'scheduled', walkers: [W1, W2, W3] })
      startOffer(r, 60)
      const windowS = (no: number) => Number(one(`select 'ROW:' || round(extract(epoch from (expires_at - created_at))) from public.dispatch_attempts where request_id = '${r}' and attempt_no = ${no};`))
      const gapS = (no: number) => Number(one(`select 'ROW:' || round(extract(epoch from (b.created_at - a.created_at))::numeric, 1) from public.dispatch_attempts a
        join public.dispatch_attempts b on b.request_id = a.request_id and b.attempt_no = a.attempt_no + 1 where a.request_id = '${r}' and a.attempt_no = ${no};`))
      const ok2 = await waitFor(() => attempts(r).includes('2:pending:W2'), 80_000, 500)
      record('T01-scheduled-first-offer-server-window', windowS(1) === 60 ? 'SERVER_60S' : `OTHER(${windowS(1)})`)
      record('T02-next-provider-after-first-scheduled-offer', ok2 && gapS(1) >= 60 && gapS(1) <= 66 ? 'AFTER_60_TO_65S' : `OTHER(${ok2} ${gapS(1)} s)`, `${gapS(1)} s`)
      const ok3 = await waitFor(() => attempts(r).includes('3:pending:W3'), 35_000, 500)
      record('T03-scheduled-subsequent-offer-server-window', windowS(2) === 20 ? 'SERVER_20S' : `OTHER(${windowS(2)})`)
      record('T04-next-provider-after-subsequent-scheduled-offer', ok3 && gapS(2) >= 20 && gapS(2) <= 26 ? 'AFTER_20_TO_25S' : `OTHER(${ok3} ${gapS(2)} s)`, `${gapS(2)} s`)
      close(r)
    })

    await t.test('H real Edge Function handlers (decline-dispatch / accept-dispatch)', async () => {
      const H = await import('../../tests/helpers/edge-harness.ts')
      H.resetHarness()
      H.useLabUpstream({ url: API, anonKey: L.anon, serviceKey: L.service })
      H.setFunctionResponse('send-push-notification', 200, { ok: true, stubbed: true })
      const decline = await H.loadEdgeFunction('decline-dispatch')
      const accept = await H.loadEdgeFunction('accept-dispatch')

      // Provider app timeout handling: late decline with the remembered attempt id after the
      // offer expired (the provider can no longer read the booking), racing the cron sweep.
      let r = booking({ attempt: 'none' })
      startOffer(r, 3)
      const a1 = attemptId(r, 1)
      await sleep(3200)
      const d = await H.invoke(decline, { token: W1.token, body: { requestId: r, attemptId: a1, timeoutSeconds: 20 } })
      await waitFor(() => attempts(r).includes('2:pending:W2'), 8000)
      record('H01-provider-late-timeout-decline', d.status === 200 && attempts(r) === '1:expired:W1,2:pending:W2' ? 'ONE_NEXT_OFFER' : `OTHER(${d.status} ${attempts(r)})`, JSON.stringify(d.body).slice(0, 200))
      record('H02-provider-cannot-read-expired-booking', bookingSeen(W1, r) === '0' ? 'HIDDEN' : 'VISIBLE')

      // Accept near / after expiry is refused; the next provider's offer is untouched.
      const acc = await H.invoke(accept, { token: W1.token, body: { requestId: r, attemptId: a1 } })
      record('H03-accept-after-expiry', acc.status !== 200 && attempts(r) === '1:expired:W1,2:pending:W2' ? 'REJECTED' : `OTHER(${acc.status} ${attempts(r)})`, JSON.stringify(acc.body).slice(0, 160))

      // The next provider accepts; a stale late decline by the first provider changes nothing.
      const a2 = attemptId(r, 2)
      const ok2 = await H.invoke(accept, { token: W2.token, body: { requestId: r, attemptId: a2 } })
      record('H04-next-provider-accepts', ok2.status === 200 && req(r).startsWith('accepted:W2') ? 'OK' : `FAIL(${ok2.status} ${req(r)})`)
      const stale = await H.invoke(decline, { token: W1.token, body: { requestId: r, attemptId: a1, timeoutSeconds: 20 } })
      record('H05-stale-decline-after-acceptance', req(r).startsWith('accepted:W2') && attempts(r) === '1:expired:W1,2:accepted:W2' ? 'NO_EFFECT' : `CHANGED(${req(r)} ${attempts(r)})`, JSON.stringify(stale.body).slice(0, 160))
      close(r)

      // Explicit decline through the handler (unchanged behaviour).
      r = booking({ attempt: 'none' })
      startOffer(r, 20)
      const dx = await H.invoke(decline, { token: W1.token, body: { requestId: r, attemptId: attemptId(r, 1), timeoutSeconds: 20 } })
      record('H06-explicit-decline', dx.status === 200 && attempts(r) === '1:rejected:W1,2:pending:W2' ? 'ADVANCED' : `OTHER(${dx.status} ${attempts(r)})`)
      close(r)
      assert.deepEqual(H.recorded.external(), [], 'no call left the lab')
    })

    await t.test('P performance, backlog and resource use', async () => {
      // Historic volume (well above production's 945 attempts / 1383 bookings).
      const histClient = newClients(1)[0]
      sqlw(`insert into public.walk_requests (id, client_id, status, dog_name, price, booking_timing, payment_status)
  select gen_random_uuid(), '${histClient}', 'completed', 'LabDog', 50, 'asap', 'paid' from generate_series(1, 10000);
insert into public.dispatch_attempts (request_id, walker_id, rank, attempt_no, status, expires_at, created_at)
  select wr.id, '${W1.id}', g, g, 'expired', now() - interval '1 day', now() - interval '1 day' from public.walk_requests wr, generate_series(1, 5) g
  where wr.client_id = '${histClient}';
analyze public.dispatch_attempts; analyze public.walk_requests;`)
      const idle: number[] = []
      for (let i = 0; i < 20; i++) {
        const s = await psqlAsync(L, "explain (analyze, format json) select * from public.process_expired_dispatch_attempts(100, 20);")
        const m = /"Execution Time": ([0-9.]+)/.exec(s.stdout)
        if (m) idle.push(Number(m[1]))
      }
      idle.sort((a, b) => a - b)
      const p50 = idle[Math.floor(idle.length / 2)]
      const max = idle[idle.length - 1]
      record('P01-idle-sweep-with-50k-attempts', max < 50 ? 'UNDER_50MS' : 'SLOW', `p50 ${p50?.toFixed(2)} ms, max ${max?.toFixed(2)} ms over ${idle.length} runs`)

      // Backlog: 150 bookings expire at once (e.g. after an outage); cleared by the cron job alone.
      const clients = newClients(150)
      const specs = clients.map((c) => bookingSql({ walkers: [W1, W2], client: c, attempt: { expiresInMs: 1000 } }))
      sqlw(specs.map((s) => s.sql).join('\n'))
      const ids = specs.map((s) => `'${s.rid}'`).join(', ')
      const started = Date.now()
      const cleared = await waitFor(() => psqlOk(L, `select count(*) from public.dispatch_attempts where request_id in (${ids}) and attempt_no = 2 and status = 'pending';`) === '150', 30_000, 500)
      record('P02-backlog-150-expired-offers', cleared ? 'CLEARED_BY_CRON' : 'NOT_CLEARED', `${Date.now() - started} ms after creation (offers expired after 1 s)`)
      const dup = psqlOk(L, `select count(*) from (select request_id from public.dispatch_attempts where request_id in (${ids}) and status = 'pending' group by request_id having count(*) > 1) x;`)
      record('P03-backlog-no-duplicate-offers', dup === '0' ? 'NONE' : 'DUPLICATES', dup)
      sqlw(`update public.walk_requests set status = 'cancelled' where id in (${ids});
update public.dispatch_attempts set status = 'cancelled' where request_id in (${ids}) and status = 'pending';`)

      // pg_cron cadence and run cost from cron.job_run_details.
      const runs = rows(psqlOk(L, `select extract(epoch from start_time) * 1000 || ' ' || extract(epoch from (end_time - start_time)) * 1000 || ' ' || status
        from cron.job_run_details where jobid = (select jobid from cron.job where jobname = 'advance-dispatch') and start_time > now() - interval '3 minutes' order by start_time;`))
        .map((l) => { const [s, d, st] = l.split(' '); return { s: Number(s), d: Number(d), st } })
      const gaps = runs.slice(1).map((r, i) => (r.s - runs[i].s) / 1000)
      const failed = runs.filter((r) => r.st !== 'succeeded' && r.st !== 'running').length
      const maxGap = Math.max(...gaps)
      const durations = runs.map((r) => r.d).filter((d) => Number.isFinite(d)).sort((a, b) => a - b)
      record('P04-cron-cadence', runs.length >= 10 && failed === 0 && maxGap <= 6.5 ? 'EVERY_5S_ALL_SUCCEEDED' : `OTHER(runs=${runs.length} failed=${failed} maxGap=${maxGap})`,
        `${runs.length} runs, gaps ${Math.min(...gaps).toFixed(1)}-${maxGap.toFixed(1)} s, duration p50 ${durations[Math.floor(durations.length / 2)]?.toFixed(1)} ms max ${durations[durations.length - 1]?.toFixed(1)} ms`)
      record('P05-cron-connections', psqlOk(L, "select current_setting('cron.use_background_workers');") === 'off' ? 'ONE_SHORT_CONNECTION_PER_RUN' : 'BACKGROUND_WORKER')
      // Remove the synthetic volume so later suites (PostgREST row caps) see a normal-sized lab.
      sqlw(`delete from public.walk_requests where client_id = '${histClient}' or id in (${ids});
analyze public.dispatch_attempts; analyze public.walk_requests;`)
      assert.equal(psqlOk(L, `select count(*) from public.walk_requests where client_id = '${histClient}' or id in (${ids});`), '0')
    })

    if (LAB_REALTIME) {
      await t.test('R Realtime: next provider receives the cron-created offer row, expired provider does not', async () => {
        const { createClient } = await import('@supabase/supabase-js')
        const sub = async (u: User, label: string) => {
          const c = createClient(API, L.anon, { auth: { persistSession: false, autoRefreshToken: false }, realtime: { params: { eventsPerSecond: 50 } } })
          c.realtime.setAuth(u.token)
          const got: Record<string, unknown>[] = []
          const ch = c.channel(`dtr-${label}-${RUN}`).on('postgres_changes', { event: '*', schema: 'public', table: 'dispatch_attempts' }, (p) => { got.push((p.new ?? {}) as Record<string, unknown>) })
          await new Promise<void>((resolve, reject) => {
            const to = setTimeout(() => reject(new Error(`subscribe ${label} timed out`)), 15_000)
            ch.subscribe((s) => { if (s === 'SUBSCRIBED') { clearTimeout(to); resolve() } })
          })
          return { c, ch, got }
        }
        const s1 = await sub(W1, 'w1')
        const s2 = await sub(W2, 'w2')
        await sleep(1500)
        const r = booking({ attempt: 'none' })
        startOffer(r, 3)
        await waitFor(() => attempts(r) === '1:expired:W1,2:pending:W2', 15_000)
        await sleep(2500)
        const w2new = s2.got.filter((x) => x.request_id === r && x.attempt_no === 2 && x.status === 'pending').length
        const w1sees2 = s1.got.filter((x) => x.request_id === r && x.attempt_no === 2).length
        record('R01-next-provider-realtime-offer', w2new >= 1 ? 'DELIVERED' : 'NOT_DELIVERED', `${s2.got.length} events`)
        record('R02-expired-provider-no-foreign-offer', w1sees2 === 0 ? 'NOT_DELIVERED' : 'LEAK')
        for (const s of [s1, s2]) { await s.c.removeChannel(s.ch); s.c.realtime.disconnect() }
        close(r)
      })
    }
  }

  await t.test(`outcomes match expected/dispatch-timeout-${mode}.txt`, () => {
    const exp = expected(mode)
    if (!LAB_REALTIME) for (const k of Object.keys(exp)) if (k.startsWith('R')) delete exp[k]
    assert.deepEqual(Object.keys(outcomes).sort(), Object.keys(exp).sort())
    for (const [k, v] of Object.entries(exp)) if (v !== '*') assert.equal(outcomes[k], v, k)
  })
  await t.test('no outbound integration calls were queued', () => assertIsolation(L))
})

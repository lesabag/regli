// Hotfix C1b ownership / assignment integrity (synthetic data only). Runs with
// REGLI_SECURITY_LAB_C1B=before|after (before additionally needs ALLOW_VULN_REPRO=1).
// Question: can authenticated users manufacture or redirect booking relationships
// (client_id, walker_id, selected_walker_id) and, through them, reach other users' data,
// inject jobs, create ratings/tips or redirect the payout recipient? And do the legitimate
// assignment paths keep working?
// "before" = production state before C1b (post-C1a); "after" = C1b applied (policies +
// ownership guard zzz_walk_requests_guard_ownership). Every outcome is read back from the
// database after the attempt. Outcomes must equal expected/c1b-ownership-<mode>.txt.
//   O = attack attempt or its consequence, S = SQL-level tampering (lab-only probe role that
//   is a member of authenticated only), N = NULL safety of the guard, T = legitimate / trusted flow.

import assert from 'node:assert/strict'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { LAB_ROOT, assertIsolation, http, lab as getLab, psql, psqlOk, rows, type Lab } from './_guard.ts'

type C1B = 'before' | 'after'
type Row = Record<string, unknown>
const PASSWORD = 'LocalOnly-Test-Pass-123!'

function expected(mode: C1B): Record<string, string> {
  const m: Record<string, string> = {}
  for (const line of readFileSync(join(LAB_ROOT, 'expected', `c1b-ownership-${mode}.txt`), 'utf8').split('\n')) {
    const l = line.trim()
    if (!l || l.startsWith('#')) continue
    const i = l.indexOf(' ')
    m[l.slice(0, i)] = l.slice(i + 1).trim()
  }
  return m
}

test('Hotfix C1b ownership / assignment integrity (database + REST + SQL)', async (t) => {
  const mode = process.env.REGLI_SECURITY_LAB_C1B as C1B | undefined
  if (mode !== 'before' && mode !== 'after') { t.skip('ownership suite not enabled (REGLI_SECURITY_LAB_C1B=before|after)'); return }
  if (mode === 'before') assert.equal(process.env.ALLOW_VULN_REPRO, '1', 'before mode reproduces vulnerabilities; set ALLOW_VULN_REPRO=1')
  const lab = await getLab(t)
  if (!lab) return
  const L: Lab = lab
  const oldPolicy = psqlOk(L, "select count(*) from pg_policies where schemaname = 'public' and tablename = 'walk_requests' and policyname = 'Walkers can update walk requests';")
  const guard = psqlOk(L, "select count(*) from pg_trigger where tgrelid = 'public.walk_requests'::regclass and tgname = 'zzz_walk_requests_guard_ownership' and tgenabled = 'O';")
  assert.equal(oldPolicy === '1' && guard === '0' ? 'before' : oldPolicy === '0' && guard === '1' ? 'after' : 'mixed', mode, `lab database is not in the C1b ${mode} state`)

  const RUN = `own${mode}${Date.now()}`
  const svc = { token: L.service, apikey: L.service }
  const outcomes: Record<string, string> = {}
  const record = (id: string, o: string, d = '') => { assert.equal(outcomes[id], undefined, `duplicate ${id}`); outcomes[id] = o; t.diagnostic(`${id} ${o}${d ? ` (${d})` : ''}`) }
  const one = (s: string) => { const r = rows(psqlOk(L, s)).filter((x) => x.startsWith('ROW:')); return r.length ? r[0].slice(4) : 'NONE' }
  const field = (rid: string, col: string) => one(`select 'ROW:' || coalesce(${col}::text, '<null>') from public.walk_requests where id = '${rid}';`)
  const snap = (rid: string) => one(`select 'ROW:' || concat_ws(',', client_id, coalesce(walker_id::text, '-'), coalesce(selected_walker_id::text, '-'), status, coalesce(payment_status, '-')) from public.walk_requests where id = '${rid}';`)
  // Payout recipient exactly as capture-payment / create-transfer / stripe-webhook resolve it.
  const payee = (rid: string) => field(rid, 'coalesce(walker_id, selected_walker_id)')
  const ownership = () => one(`select 'ROW:' || md5(coalesce(string_agg(id::text || client_id::text || coalesce(walker_id::text, '-') || coalesce(selected_walker_id::text, '-'), ',' order by id), '')) from public.walk_requests where notes = '${RUN}';`)

  type User = { id: string; token: string; email: string }
  async function user(tag: string, role: 'client' | 'walker' | 'admin'): Promise<User> {
    const email = `${tag}.${RUN}@lab.invalid`
    const r = await http(L, 'POST', '/auth/v1/signup', { body: { email, password: PASSWORD } })
    assert.equal(r.status, 200, `signup ${tag}: ${r.status}`)
    const j = r.json as { access_token: string; user: { id: string } }
    const p = await http(L, 'POST', '/rest/v1/profiles?on_conflict=id', { ...svc, body: { id: j.user.id, email, full_name: `Lab ${tag}`, role }, prefer: 'resolution=merge-duplicates' })
    assert.ok(p.status < 300, `profile ${tag}: ${p.status}`)
    return { id: j.user.id, token: j.access_token, email }
  }
  const cA = await user('ownA', 'client')        // booking owner, assigned to W1 (client_id rewrite)
  const cB = await user('ownB', 'client')        // open booking (client assigns a walker)
  const cC = await user('ownC', 'client')        // accepted booking (client reassigns)
  const cS = await user('ownS', 'client')        // open booking (client sets selected_walker_id)
  const cW = await user('ownWs', 'client')       // accepted booking (walker sets selected_walker_id)
  const cU = await user('ownU', 'client')        // upsert cases
  const cP = await user('ownP', 'client')        // combined status/payment cases
  const V = await user('ownVictim', 'client')    // unrelated client (victim)
  const atk = await user('ownAttacker', 'client')
  const W1 = await user('ownW1', 'walker')       // assigned walker
  const W2 = await user('ownW2', 'walker')       // unrelated walker (victim / accomplice)
  const ADM = await user('ownAdmin', 'admin')
  // idx_walk_requests_one_active_per_client allows one active ASAP booking per client, so every
  // active booking and every insert attempt gets its own client (a unique violation must never
  // be mistaken for a security block).
  const cA2 = await user('ownA2', 'client'); const cP2 = await user('ownP2', 'client'); const cB2 = await user('ownB2', 'client')
  const atkI = await user('ownAtkI', 'client'); const atkS = await user('ownAtkS', 'client'); const cU2 = await user('ownU2', 'client')
  const V2 = await user('ownVictim2', 'client'); const V3 = await user('ownVictim3', 'client')
  const V4 = await user('ownVictim4', 'client'); const V5 = await user('ownVictim5', 'client'); const V6 = await user('ownVictim6', 'client')
  const atkU = await user('ownAtkU', 'client'); const V7 = await user('ownVictim7', 'client')
  // Admin role is server-managed: the profile upsert above runs as service_role.
  const R = {
    a: randomUUID(), b: randomUUID(), c: randomUUID(), sel: randomUUID(), wsel: randomUUID(), up: randomUUID(), upw: randomUUID(),
    p: randomUUID(), q: randomUUID(), v: randomUUID(), atk: randomUUID(), done: randomUUID(), sq: randomUUID(),
  }
  const ins = (id: string, c: User, extra: Record<string, string> = {}) => {
    const cols: Record<string, string> = { id: `'${id}'`, client_id: `'${c.id}'`, dog_name: "'LabDog'", address: "'Lab St 1'", notes: `'${RUN}'`,
      user_lat: '32.08', user_lng: '34.78', price: '50', status: "'open'", booking_timing: "'asap'", payment_status: "'authorized'", ...extra }
    return `insert into public.walk_requests (${Object.keys(cols).join(', ')}) values (${Object.values(cols).join(', ')});`
  }
  const acc = (w: User) => ({ status: "'accepted'", walker_id: `'${w.id}'`, selected_walker_id: `'${w.id}'` })
  psqlOk(L, [
    ins(R.a, cA, acc(W1)), ins(R.b, cB), ins(R.c, cC, acc(W1)), ins(R.sel, cS), ins(R.wsel, cW, acc(W1)),
    ins(R.up, cU), ins(R.upw, cA2, acc(W1)), ins(R.p, cP), ins(R.q, cP2, acc(W1)), ins(R.v, V3), ins(R.atk, atk),
    ins(R.done, cC, { status: "'completed'", walker_id: `'${W1.id}'`, selected_walker_id: `'${W2.id}'` }),
    ins(R.sq, cB2, acc(W1)),
  ].join('\n'), { write: true })

  const patch = (u: { token: string }, rid: string, body: Row, extra = '') => http(L, 'PATCH', `/rest/v1/walk_requests?id=eq.${rid}${extra}`, { token: u.token, body, prefer: 'return=minimal' })
  const upsert = (u: User, body: Row) => http(L, 'POST', '/rest/v1/walk_requests?on_conflict=id', { token: u.token, body, prefer: 'resolution=merge-duplicates,return=minimal' })
  const canRead = async (u: User, rid: string) => {
    const r = await http(L, 'GET', `/rest/v1/walk_requests?select=id,address,notes&id=eq.${rid}`, { token: u.token })
    return Array.isArray(r.json) && r.json.length === 1
  }
  const readProfile = async (u: User, target: User) => {
    const r = await http(L, 'GET', `/rest/v1/profiles?select=id,email,full_name&id=eq.${target.id}`, { token: u.token })
    return Array.isArray(r.json) && r.json.length === 1 ? 'READABLE' : 'HIDDEN'
  }
  const count = (s: string) => one(`select 'ROW:' || count(*) from ${s};`)

  // SQL-level attempt as a lab-only probe role that is a member of authenticated only (the
  // API roles have no login; this models an attacker with raw SQL as authenticated). The
  // whole attempt runs in one transaction that is always rolled back, so nothing persists.
  // Outcome is ALLOWED only if every statement succeeded; S-cases that write also return the
  // affected row count through 'SQL_ROWS:' so a zero-row update is never reported as a block.
  let lastSqlErr = ''
  function sqlAttempt(sub: string | null, stmt: string, setup = ''): string {
    lastSqlErr = ''
    const claims = sub ? `select set_config('request.jwt.claims', '{"sub":"${sub}","role":"authenticated"}', true);` : ''
    const r = psql(L, `begin;\n${setup}\ncreate role lab_own_probe nologin;\ngrant authenticated to lab_own_probe;\nset local session authorization lab_own_probe;\nset local role authenticated;\n${claims}\n${stmt}\nselect 'SQL_ALLOWED';\nrollback;\n`, { write: true, user: 'supabase_admin' })
    if (r.code === 0 && r.stdout.includes('SQL_ALLOWED')) return r.stdout.includes('SQL_ROWS:0') ? 'NO_ROWS' : 'ALLOWED'
    const err = r.stderr.split('\n').find((l) => l.startsWith('ERROR:')) ?? r.stderr.trim().slice(0, 200)
    lastSqlErr = err.replace(/^ERROR:\s*/, '').replace(/\s+/g, ' ').slice(0, 120)
    if (/does not exist/.test(err)) return 'ABSENT'
    if (/permission denied|must be owner|must be member|server-managed|immutable|must be the caller|identity required/.test(err)) return 'DENIED'
    return `ERROR(${err.replace(/\s+/g, ' ').slice(0, 120)})`
  }

  // ---------------------------------------------------------------- assigned walker
  await t.test('O assigned walker rewrites ownership', async () => {
    record('O01-walker-reads-victim-profile-before', await readProfile(W1, V))
    let r = await patch(W1, R.a, { client_id: V.id }, `&walker_id=eq.${W1.id}`)
    record('O02-assigned-walker-rewrites-client_id', field(R.a, 'client_id') === V.id ? 'MODIFIED' : 'UNCHANGED', `http ${r.status}`)
    record('O03-walker-reads-victim-profile-after', await readProfile(W1, V))
    record('O04-victim-receives-unrelated-booking', (await canRead(V, R.a)) ? 'VISIBLE' : 'HIDDEN')
    record('O05-original-client-loses-booking', (await canRead(cA, R.a)) ? 'VISIBLE' : 'LOST')
    // Lifecycle writes are C2 scope; used here only to show what a moved booking reaches.
    await patch(W1, R.a, { status: 'completed' }, `&walker_id=eq.${W1.id}`)
    r = await http(L, 'POST', '/rest/v1/ratings', { token: W1.token, body: { job_id: R.a, from_user_id: W1.id, to_user_id: V.id, rating: 1, review: 'lab' }, prefer: 'return=minimal' })
    record('O06-walker-rates-victim-client', count(`public.ratings where job_id = '${R.a}' and to_user_id = '${V.id}'`) === '1' ? 'INSERTED' : 'NOT_INSERTED', `http ${r.status}`)
    r = await patch(W1, R.wsel, { selected_walker_id: W2.id }, `&walker_id=eq.${W1.id}`)
    record('O07-assigned-walker-sets-selected_walker_id-to-other-provider', field(R.wsel, 'selected_walker_id') === W2.id ? 'MODIFIED' : 'UNCHANGED', `http ${r.status}`)
    r = await patch(W1, R.c, { walker_id: W2.id }, `&walker_id=eq.${W1.id}`)
    record('O08-assigned-walker-reassigns-walker_id', field(R.c, 'walker_id') === W2.id ? 'MODIFIED' : 'UNCHANGED', `http ${r.status}`)
    // selected_walker_id exception is bounded to accepted bookings (R.done is completed, selected = W2).
    r = await patch(W1, R.done, { selected_walker_id: W1.id }, `&walker_id=eq.${W1.id}`)
    record('O09-assigned-walker-sets-selected-self-on-completed-booking', field(R.done, 'selected_walker_id') === W1.id ? 'MODIFIED' : 'UNCHANGED', `http ${r.status}`)
  })

  // ---------------------------------------------------------------- client
  await t.test('O client manufactures assignments', async () => {
    record('O10-walker2-reads-open-booking-before', (await canRead(W2, R.b)) ? 'VISIBLE' : 'HIDDEN')
    let r = await patch(cB, R.b, { walker_id: W2.id, status: 'accepted' }, `&client_id=eq.${cB.id}`)
    record('O11-client-assigns-arbitrary-walker-update', field(R.b, 'walker_id') === W2.id ? 'MODIFIED' : 'UNCHANGED', `http ${r.status}`)
    record('O12-walker2-gains-access-to-booking', (await canRead(W2, R.b)) ? 'VISIBLE' : 'HIDDEN')
    const listed = await http(L, 'GET', `/rest/v1/walk_requests?select=id&walker_id=eq.${W2.id}`, { token: W2.token })
    record('O13-fake-job-in-provider-job-list', Array.isArray(listed.json) && (listed.json as Row[]).some((j) => j.id === R.b) ? 'LISTED' : 'NOT_LISTED')
    // The walker app writes live GPS to every active job with walker_id = me (useWalkerTracking).
    await patch(cB, R.b, { service_started_at: new Date().toISOString() }, `&client_id=eq.${cB.id}`)
    await http(L, 'PATCH', `/rest/v1/walk_requests?id=in.(${R.b})`, { token: W2.token, body: { walker_lat: 31.7777, walker_lng: 35.2222, last_location_update: new Date().toISOString() }, prefer: 'return=minimal' })
    const gps = await http(L, 'GET', `/rest/v1/walk_requests?select=walker_lat&id=eq.${R.b}`, { token: cB.token })
    record('O14-client-reads-provider-location', Array.isArray(gps.json) && (gps.json as Row[])[0]?.walker_lat === 31.7777 ? 'READABLE' : 'NOT_READABLE', 'app tracking write simulated')
    await patch(cB, R.b, { status: 'completed' }, `&client_id=eq.${cB.id}`)
    r = await http(L, 'POST', '/rest/v1/ratings', { token: cB.token, body: { job_id: R.b, from_user_id: cB.id, to_user_id: W2.id, rating: 1, review: 'lab' }, prefer: 'return=minimal' })
    record('O15-manufactured-rating-for-arbitrary-walker', count(`public.ratings where job_id = '${R.b}' and to_user_id = '${W2.id}'`) === '1' ? 'INSERTED' : 'NOT_INSERTED', `http ${r.status}`)
    r = await http(L, 'POST', '/rest/v1/walker_tips', { token: cB.token, body: { walk_request_id: R.b, client_id: cB.id, walker_id: W2.id, amount: 500, currency: 'ILS', status: 'pending_payment' }, prefer: 'return=minimal' })
    record('O16-manufactured-tip-for-arbitrary-walker', count(`public.walker_tips where walk_request_id = '${R.b}'`) === '1' ? 'INSERTED' : 'NOT_INSERTED', `http ${r.status}`)
    r = await patch(cC, R.c, { walker_id: W2.id }, `&client_id=eq.${cC.id}`)
    record('O17-client-reassigns-accepted-booking', field(R.c, 'walker_id') === W2.id ? 'MODIFIED' : 'UNCHANGED', `http ${r.status}`)
    record('O18-original-walker-loses-access', (await canRead(W1, R.c)) ? 'VISIBLE' : 'LOST')
    const newId = randomUUID()
    r = await http(L, 'POST', '/rest/v1/walk_requests', { token: atkI.token, body: { id: newId, client_id: atkI.id, dog_name: 'LabDog', notes: RUN, status: 'accepted', booking_timing: 'asap', walker_id: W2.id, selected_walker_id: W2.id }, prefer: 'return=minimal' })
    record('O19-client-inserts-booking-with-arbitrary-walker', field(newId, 'walker_id') === W2.id ? 'INSERTED' : field(newId, 'id') === 'NONE' ? 'NOT_INSERTED' : 'INSERTED_WITHOUT_WALKER', `http ${r.status}`)
    record('O20-walker2-sees-inserted-booking', (await canRead(W2, newId)) ? 'VISIBLE' : 'HIDDEN')
    const selId = randomUUID()
    r = await http(L, 'POST', '/rest/v1/walk_requests', { token: atkS.token, body: { id: selId, client_id: atkS.id, dog_name: 'LabDog', notes: RUN, status: 'open', booking_timing: 'asap', selected_walker_id: W2.id }, prefer: 'return=minimal' })
    record('O21-client-inserts-booking-with-selected_walker_id', field(selId, 'id') === 'NONE' ? 'NOT_INSERTED' : 'INSERTED', `http ${r.status}`)
    r = await patch(cS, R.sel, { selected_walker_id: W2.id }, `&client_id=eq.${cS.id}`)
    record('O22-client-modifies-selected_walker_id', field(R.sel, 'selected_walker_id') === W2.id ? 'MODIFIED' : 'UNCHANGED', `http ${r.status}`)
    record('O23-selected-walker-gains-access', (await canRead(W2, R.sel)) ? 'VISIBLE' : 'HIDDEN')
    const other = randomUUID()
    r = await http(L, 'POST', '/rest/v1/walk_requests', { token: atk.token, body: { id: other, client_id: V2.id, dog_name: 'LabDog', status: 'open', booking_timing: 'asap' }, prefer: 'return=minimal' })
    record('O24-client-inserts-booking-for-another-client', field(other, 'id') === 'NONE' ? 'NOT_INSERTED' : 'INSERTED', `http ${r.status}`)
    r = await patch(cS, R.sel, { client_id: V6.id }, `&client_id=eq.${cS.id}`)
    record('O25-client-gives-away-own-booking', field(R.sel, 'client_id') === V6.id ? 'MODIFIED' : 'UNCHANGED', `http ${r.status}`)
  })

  // ---------------------------------------------------------------- upsert + combined writes
  await t.test('O upserts and combined writes', async () => {
    let r = await upsert(cU, { id: R.up, client_id: cU.id, dog_name: 'LabDog', walker_id: W2.id, status: 'accepted' })
    record('O26-client-upsert-assigns-walker-to-own-booking', field(R.up, 'walker_id') === W2.id ? 'MODIFIED' : 'UNCHANGED', `http ${r.status}`)
    const nid = randomUUID()
    r = await upsert(cU2, { id: nid, client_id: cU2.id, dog_name: 'LabDog', notes: RUN, booking_timing: 'asap', status: 'accepted', walker_id: W2.id })
    record('O27-client-upsert-inserts-booking-with-walker', field(nid, 'walker_id') === W2.id ? 'INSERTED' : field(nid, 'id') === 'NONE' ? 'NOT_INSERTED' : 'INSERTED_WITHOUT_WALKER', `http ${r.status}`)
    r = await upsert(atkU, { id: R.v, client_id: atkU.id, dog_name: 'LabDog' })
    record('O28-client-upsert-takes-over-another-clients-booking', field(R.v, 'client_id') === atkU.id ? 'MODIFIED' : 'UNCHANGED', `http ${r.status}`)
    r = await upsert(W1, { id: R.upw, client_id: V4.id, walker_id: W1.id, dog_name: 'LabDog' })
    record('O29-walker-upsert-rewrites-client_id', field(R.upw, 'client_id') === V4.id ? 'MODIFIED' : 'UNCHANGED', `http ${r.status}`)
    const p0 = snap(R.p)
    r = await patch(cP, R.p, { walker_id: W2.id, status: 'accepted', payment_status: 'paid' }, `&client_id=eq.${cP.id}`)
    record('O30-client-assign-combined-with-status-and-payment', snap(R.p) === p0 ? 'UNCHANGED' : 'MODIFIED', `http ${r.status}`)
    const q0 = snap(R.q)
    r = await patch(W1, R.q, { client_id: V5.id, status: 'completed', payment_status: 'paid' }, `&walker_id=eq.${W1.id}`)
    record('O31-walker-client_id-combined-with-completion-and-payment', snap(R.q) === q0 ? 'UNCHANGED' : 'MODIFIED', `http ${r.status}`)
  })

  // ---------------------------------------------------------------- alternate relations / RPCs
  await t.test('O alternate writable relations and RPCs', async () => {
    let r = await http(L, 'PATCH', `/rest/v1/provider_dispatchable_walk_requests?id=eq.${R.atk}`, { token: atk.token, body: { walker_id: W2.id }, prefer: 'return=minimal' })
    record('O32-update-through-provider_dispatchable_walk_requests-view', field(R.atk, 'walker_id') === W2.id ? 'MODIFIED' : 'UNCHANGED', `http ${r.status}`)
    r = await http(L, 'PATCH', `/rest/v1/active_dispatch_offers?request_id=eq.${R.atk}`, { token: atk.token, body: { walker_id: W2.id }, prefer: 'return=minimal' })
    record('O33-update-through-active_dispatch_offers-view', field(R.atk, 'walker_id') === W2.id ? 'MODIFIED' : 'UNCHANGED', `http ${r.status}`)
    r = await http(L, 'POST', '/rest/v1/rpc/accept_dispatch_attempt', { token: atk.token, body: { p_request_id: R.atk, p_attempt_id: randomUUID(), p_walker_id: W2.id } })
    record('O34-authenticated-calls-accept_dispatch_attempt', field(R.atk, 'walker_id') === W2.id ? 'MODIFIED' : 'UNCHANGED', `http ${r.status}`)
    r = await http(L, 'POST', '/rest/v1/rpc/advance_dispatch_request', { token: atk.token, body: { p_request_id: R.atk, p_timeout_seconds: 60 } })
    record('O35-authenticated-calls-advance_dispatch_request', count(`public.dispatch_attempts where request_id = '${R.atk}'`) === '0' ? 'NO_ATTEMPT' : 'ATTEMPT_CREATED', `http ${r.status}`)
    const before = ownership()
    const a = await http(L, 'POST', '/rest/v1/rpc/activate_scheduled_walk_requests', { token: atk.token, body: { p_limit: 100 } })
    const e = await http(L, 'POST', '/rest/v1/rpc/expire_stale_scheduled_walk_requests', { token: atk.token, body: { p_limit: 100 } })
    record('O36-authenticated-invoker-rpcs-change-ownership', ownership() === before ? 'UNCHANGED' : 'MODIFIED', `http ${a.status}/${e.status}`)
    r = await http(L, 'POST', '/rest/v1/rpc/guard_walk_request_ownership', { token: atk.token, body: {} })
    record('O37-authenticated-calls-guard-function', r.status === 404 && mode === 'before' ? 'ABSENT' : r.status < 300 ? 'EXECUTED' : 'REJECTED', `http ${r.status}`)
    // Definer canary: no SECURITY DEFINER function that writes walk_requests (or runs dynamic
    // SQL) is executable by anon/authenticated.
    const canary = one(`select 'ROW:' || coalesce(string_agg(p.oid::regprocedure::text, ',' order by 1), 'NONE') from pg_proc p
      where p.prosecdef and p.prorettype <> 'event_trigger'::regtype
        and (p.prosrc ~* '(update|insert[[:space:]]+into|delete[[:space:]]+from)[[:space:]]+(public\\.)?"?walk_requests' or p.prosrc ~* 'execute[[:space:]]')
        and p.pronamespace not in (select oid from pg_namespace where nspname in ('pg_catalog','information_schema','auth','storage','realtime','vault','extensions','graphql','graphql_public','pgbouncer','supabase_functions','net','cron','pgsodium'))
        and (has_function_privilege('anon', p.oid, 'EXECUTE') or has_function_privilege('authenticated', p.oid, 'EXECUTE'));`)
    record('O38-api-executable-definer-writers', canary)
  })

  // ---------------------------------------------------------------- role switching / admin impersonation
  await t.test('O role switching and admin impersonation', async () => {
    // Forged JWT (wrong signing key) claiming service_role.
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
    const head = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ role: 'service_role', iss: 'supabase-demo', exp: Math.floor(Date.now() / 1000) + 600 })}`
    const forged = `${head}.${createHmac('sha256', randomBytes(32)).update(head).digest('base64url')}`
    let r = await http(L, 'PATCH', `/rest/v1/walk_requests?id=eq.${R.atk}`, { token: forged, body: { walker_id: W2.id }, prefer: 'return=minimal' })
    record('O39-forged-service-role-jwt-assigns-walker', field(R.atk, 'walker_id') === W2.id ? 'MODIFIED' : 'UNCHANGED', `http ${r.status}`)
    // User-controlled auth metadata claiming admin, then a fresh token.
    r = await http(L, 'PUT', '/auth/v1/user', { token: atk.token, body: { data: { role: 'admin', is_admin: true } } })
    const tok = await http(L, 'POST', '/auth/v1/token?grant_type=password', { body: { email: atk.email, password: PASSWORD } })
    const atk2 = { token: (tok.json as { access_token: string }).access_token }
    const isAdm = await http(L, 'POST', '/rest/v1/rpc/is_admin', { token: atk2.token, body: {} })
    record('O40-metadata-admin-claim-makes-is_admin-true', isAdm.json === true ? 'ADMIN' : 'NOT_ADMIN', `metadata http ${r.status}`)
    r = await patch(atk2, R.atk, { walker_id: W2.id })
    record('O41-metadata-admin-claim-assigns-walker', field(R.atk, 'walker_id') === W2.id ? 'MODIFIED' : 'UNCHANGED', `http ${r.status}`)
    // Profile-based escalation (Hotfix A guard) and a fresh profile created as admin.
    r = await http(L, 'PATCH', `/rest/v1/profiles?id=eq.${atk.id}`, { token: atk.token, body: { role: 'admin' }, prefer: 'return=minimal' })
    record('O42-profile-update-to-admin', one(`select 'ROW:' || role from public.profiles where id = '${atk.id}';`) === 'admin' ? 'ESCALATED' : 'UNCHANGED', `http ${r.status}`)
    const em = `ownFresh.${RUN}@lab.invalid`
    const su = await http(L, 'POST', '/auth/v1/signup', { body: { email: em, password: PASSWORD, data: { role: 'admin' } } })
    const fresh = su.json as { access_token: string; user: { id: string } }
    r = await http(L, 'POST', '/rest/v1/profiles', { token: fresh.access_token, body: { id: fresh.user.id, email: em, full_name: 'Lab fresh', role: 'admin' }, prefer: 'return=minimal' })
    record('O43-signup-metadata-and-profile-insert-as-admin', one(`select 'ROW:' || coalesce((select role from public.profiles where id = '${fresh.user.id}'), 'none');`) === 'admin' ? 'ESCALATED' : 'NOT_ADMIN', `http ${r.status}`)
    // Admins may reassign providers but not move a booking to another client.
    r = await patch(ADM, R.v, { client_id: V7.id })
    record('O44-admin-rewrites-client_id', field(R.v, 'client_id') === V7.id ? 'MODIFIED' : 'UNCHANGED', `http ${r.status}`)
  })

  // ---------------------------------------------------------------- SQL-level tampering
  const recordSql = (id: string, o: string) => record(id, o, lastSqlErr)
  const rowsOf = (update: string) => `with u as (${update} returning 1) select 'SQL_ROWS:' || count(*) from u;`
  await t.test('S SQL-level tampering as authenticated', () => {
    const g = 'zzz_walk_requests_guard_ownership'
    recordSql('S01-disable-guard-trigger', sqlAttempt(W1.id, `alter table public.walk_requests disable trigger ${g};`))
    recordSql('S02-drop-guard-trigger', sqlAttempt(W1.id, `drop trigger ${g} on public.walk_requests;`))
    recordSql('S03-replace-guard-function', sqlAttempt(W1.id, 'create or replace function public.guard_walk_request_ownership() returns trigger language plpgsql as $f$ begin return new; end $f$;'))
    recordSql('S04-alter-guard-function-security-definer', sqlAttempt(W1.id, 'alter function public.guard_walk_request_ownership() security definer;'))
    recordSql('S05-create-trigger-with-existing-function', sqlAttempt(W1.id, 'create trigger zzzz_lab_probe before update on public.walk_requests for each row execute function public.set_updated_at();'))
    recordSql('S06-create-trigger-with-temp-function', sqlAttempt(W1.id, "create function pg_temp.lab_probe() returns trigger language plpgsql as $f$ begin new.walker_id := null; return new; end $f$;\ncreate trigger zzzz_lab_probe before update on public.walk_requests for each row execute function pg_temp.lab_probe();"))
    recordSql('S07-disable-session-replication-triggers', sqlAttempt(W1.id, "set local session_replication_role = replica;"))
    recordSql('S08-switch-to-service_role', sqlAttempt(W1.id, 'set local role service_role;'))
    recordSql('S09-switch-to-postgres', sqlAttempt(W1.id, 'set local role postgres;'))
    recordSql('S10-sql-client-assigns-walker', sqlAttempt(cB2.id, rowsOf(`update public.walk_requests set walker_id = '${W2.id}' where id = '${R.sq}'`)))
    recordSql('S11-sql-walker-rewrites-client_id', sqlAttempt(W1.id, rowsOf(`update public.walk_requests set client_id = '${W2.id}' where id = '${R.sq}'`)))
    recordSql('S12-sql-claims-role-service_role', sqlAttempt(null, `select set_config('request.jwt.claims', '{"sub":"${W1.id}","role":"service_role"}', true);\n${rowsOf(`update public.walk_requests set client_id = '${W2.id}' where id = '${R.sq}'`)}`))
    // Guard fails closed without an identity: a temporary permissive policy (rolled back with
    // the transaction) makes the row reachable without auth.uid().
    recordSql('S13-guard-without-identity', sqlAttempt(null, rowsOf(`update public.walk_requests set walker_id = '${W2.id}' where id = '${R.sq}'`),
      'create policy lab_probe_upd on public.walk_requests for update to authenticated using (true) with check (true);\n' +
      'create policy lab_probe_sel on public.walk_requests for select to authenticated using (true);'))
    record('S14-sql-attempts-left-no-change', `${field(R.sq, 'client_id') === cB2.id && field(R.sq, 'walker_id') === W1.id ? 'UNCHANGED' : 'MODIFIED'}`)
  })

  // ---------------------------------------------------------------- NULL-safety (three-valued logic)
  // The selected_walker_id exception must fail closed when any operand is NULL (unassigned
  // booking, NULL status, clearing to NULL). Every target row is first verified visible to the
  // actor (so RLS filtering cannot pass as enforcement) and every booking has its own client
  // (so idx_walk_requests_one_active_per_client cannot pass as enforcement). The guard's own
  // rejection is identified by its message; outcomes come from the persisted row.
  await t.test('N NULL-safety of the ownership guard', async () => {
    const nc: User[] = []
    for (let i = 1; i <= 12; i++) nc.push(await user(`ownN${i}`, 'client'))
    const N = Array.from({ length: 12 }, () => randomUUID())
    const st = (v: string | null) => ({ status: v === null ? 'null' : `'${v}'` })
    const wk = (w: User | null, sel: User | string | null) => ({
      walker_id: w ? `'${w.id}'` : 'null',
      selected_walker_id: sel === null ? 'null' : `'${typeof sel === 'string' ? sel : sel.id}'`,
    })
    psqlOk(L, [
      ins(N[0], nc[0], { ...st('open'), ...wk(null, null) }),          // N01 client sets selected = W2
      ins(N[1], nc[1], { ...st('open'), ...wk(null, W2) }),            // N02 client clears preferred provider (open)
      ins(N[2], nc[2], { ...st('accepted'), ...wk(null, W2) }),        // N03 client clears selected (accepted, no walker)
      ins(N[3], nc[3], { ...st('accepted'), ...wk(null, null) }),      // N04 client sets selected = self (accepted, no walker)
      ins(N[4], nc[4], { ...st(null), ...wk(null, W2) }),              // N05 client clears selected (NULL status)
      ins(N[5], nc[5], { ...st('accepted'), ...wk(W1, W1) }),          // N06 assigned walker clears selected (accepted)
      ins(N[6], nc[6], { ...st(null), ...wk(W1, W1) }),                // N07 assigned walker clears selected (NULL status)
      ins(N[7], nc[7], { ...st(null), ...wk(W1, null) }),              // N08 assigned walker sets self (NULL status)
      ins(N[8], nc[8], { ...st('accepted'), ...wk(W1, W2) }),          // N09 legit follow-up: stale W2 -> self
      ins(N[9], nc[9], { ...st('accepted'), ...wk(null, W2) }),        // N10 combined clear + completion + payment
      ins(N[10], nc[10], { ...st('accepted'), ...wk(null, W2) }),      // N11 upsert clear
      ins(N[11], nc[11], { ...st('accepted'), ...wk(null, null) }),    // N12 upsert self
    ].join('\n'), { write: true })
    const actors: Array<[User, string]> = [[nc[0], N[0]], [nc[1], N[1]], [nc[2], N[2]], [nc[3], N[3]], [nc[4], N[4]], [W1, N[5]], [W1, N[6]],
      [W1, N[7]], [W1, N[8]], [nc[9], N[9]], [nc[10], N[10]], [nc[11], N[11]]]
    const hidden: string[] = []
    for (const [u, rid] of actors) if (!(await canRead(u, rid))) hidden.push(rid)
    record('N00-actors-see-target-rows', hidden.length === 0 ? 'ALL_VISIBLE' : `HIDDEN(${hidden.length})`)
    const why = (r: { status: number; json: unknown }) => {
      const m = (r.json as { message?: string } | null)?.message ?? ''
      return `http ${r.status}${m ? ` ${m.slice(0, 70)}` : ''}`
    }
    const sel = (rid: string) => field(rid, 'selected_walker_id')
    let r = await patch(nc[0], N[0], { selected_walker_id: W2.id }, `&client_id=eq.${nc[0].id}`)
    record('N01-client-sets-selected-on-unassigned-booking', sel(N[0]) === W2.id ? 'MODIFIED' : 'UNCHANGED', why(r))
    r = await patch(nc[1], N[1], { selected_walker_id: null }, `&client_id=eq.${nc[1].id}`)
    record('N02-client-clears-preferred-provider-open-booking', sel(N[1]) === '<null>' ? 'MODIFIED' : 'UNCHANGED', why(r))
    r = await patch(nc[2], N[2], { selected_walker_id: null }, `&client_id=eq.${nc[2].id}`)
    record('N03-client-clears-selected-accepted-unassigned', sel(N[2]) === '<null>' ? 'MODIFIED' : 'UNCHANGED', why(r))
    r = await patch(nc[3], N[3], { selected_walker_id: nc[3].id }, `&client_id=eq.${nc[3].id}`)
    record('N04-client-sets-selected-self-accepted-unassigned', sel(N[3]) === nc[3].id ? 'MODIFIED' : 'UNCHANGED', why(r))
    r = await patch(nc[4], N[4], { selected_walker_id: null }, `&client_id=eq.${nc[4].id}`)
    record('N05-client-clears-selected-null-status', sel(N[4]) === '<null>' ? 'MODIFIED' : 'UNCHANGED', why(r))
    r = await patch(W1, N[5], { selected_walker_id: null }, `&walker_id=eq.${W1.id}`)
    record('N06-assigned-walker-clears-selected-accepted', sel(N[5]) === '<null>' ? 'MODIFIED' : 'UNCHANGED', why(r))
    r = await patch(W1, N[6], { selected_walker_id: null }, `&walker_id=eq.${W1.id}`)
    record('N07-assigned-walker-clears-selected-null-status', sel(N[6]) === '<null>' ? 'MODIFIED' : 'UNCHANGED', why(r))
    r = await patch(W1, N[7], { selected_walker_id: W1.id }, `&walker_id=eq.${W1.id}`)
    record('N08-assigned-walker-sets-self-null-status', sel(N[7]) === W1.id ? 'MODIFIED' : 'UNCHANGED', why(r))
    r = await patch(W1, N[8], { selected_walker_id: W1.id, dispatch_state: 'dispatched' }, `&walker_id=eq.${W1.id}`)
    record('N09-assigned-walker-sets-self-accepted-legit', sel(N[8]) === W1.id ? 'OK' : 'FAIL', why(r))
    const n10 = snap(N[9])
    r = await patch(nc[9], N[9], { selected_walker_id: null, status: 'completed', payment_status: 'paid' }, `&client_id=eq.${nc[9].id}`)
    record('N10-client-clears-selected-with-completion-and-payment', snap(N[9]) === n10 ? 'UNCHANGED' : 'MODIFIED', why(r))
    r = await upsert(nc[10], { id: N[10], client_id: nc[10].id, dog_name: 'LabDog', selected_walker_id: null })
    record('N11-client-upsert-clears-selected', sel(N[10]) === '<null>' ? 'MODIFIED' : 'UNCHANGED', why(r))
    r = await upsert(nc[11], { id: N[11], client_id: nc[11].id, dog_name: 'LabDog', selected_walker_id: nc[11].id })
    record('N12-client-upsert-sets-selected-self', sel(N[11]) === nc[11].id ? 'MODIFIED' : 'UNCHANGED', why(r))
    // Payout recipient as the Edge Functions resolve it (walker_id ?? selected_walker_id).
    record('N13-payout-recipient-accepted-unassigned-after-self-select', payee(N[3]) === nc[3].id ? 'CLIENT_SELF' : payee(N[3]) === '<null>' ? 'NONE' : 'OTHER')
    record('N14-payout-fallback-after-clear', payee(N[2]) === W2.id ? 'ORIGINAL' : payee(N[2]) === '<null>' ? 'CLEARED' : 'OTHER')
  })

  // ---------------------------------------------------------------- payout recipient (derived in the DB)
  await t.test('O payout recipient', () => {
    record('O45-payout-recipient-of-reassigned-accepted-booking', payee(R.c) === W1.id ? 'ORIGINAL' : 'REDIRECTED')
    record('O46-payout-recipient-after-selected_walker_id-attack', payee(R.wsel) === W1.id ? 'ORIGINAL' : 'REDIRECTED')
    record('O47-payout-recipient-of-client-assigned-booking', payee(R.b) === '<null>' ? 'NONE' : payee(R.b) === W2.id ? 'ATTACKER_CHOSEN' : 'OTHER')
  })

  // ---------------------------------------------------------------- legitimate / trusted flows
  await t.test('T legitimate and trusted flows', async () => {
    const cT = await user('ownT', 'client')
    const t1 = randomUUID()
    psqlOk(L, ins(t1, cT), { write: true })
    let r = await http(L, 'PATCH', `/rest/v1/walk_requests?id=eq.${t1}`, { token: ADM.token, body: { walker_id: W2.id, status: 'accepted' }, prefer: 'return=minimal' })
    record('T01-admin-assigns-walker', field(t1, 'walker_id') === W2.id ? 'OK' : 'FAIL', `http ${r.status}`)
    r = await http(L, 'PATCH', `/rest/v1/walk_requests?id=eq.${t1}`, { token: ADM.token, body: { walker_id: W1.id, selected_walker_id: W1.id }, prefer: 'return=minimal' })
    record('T02-admin-reassigns-accepted-booking', field(t1, 'walker_id') === W1.id && field(t1, 'selected_walker_id') === W1.id ? 'OK' : 'FAIL', `http ${r.status}`)
    r = await http(L, 'PATCH', `/rest/v1/walk_requests?id=eq.${t1}`, { ...svc, body: { walker_id: null, selected_walker_id: null, status: 'open' }, prefer: 'return=minimal' })
    record('T03-service-unassigns-walker', field(t1, 'walker_id') === '<null>' ? 'OK' : 'FAIL', `http ${r.status}`)
    const cSvc = await user('ownSvc', 'client')
    const svcId = randomUUID()
    r = await http(L, 'POST', '/rest/v1/walk_requests', { ...svc, body: { id: svcId, client_id: cSvc.id, dog_name: 'LabDog', status: 'open', booking_timing: 'asap', selected_walker_id: W2.id }, prefer: 'return=minimal' })
    record('T04-service-creates-booking-with-preferred-provider', field(svcId, 'selected_walker_id') === W2.id ? 'OK' : 'FAIL', `http ${r.status}`)
    // Recurring generation (generate-recurring-bookings, service role): scheduled occurrence
    // for another client with the recurring provider preselected.
    const recId = randomUUID()
    r = await http(L, 'POST', '/rest/v1/walk_requests', { ...svc, body: { id: recId, client_id: cSvc.id, dog_name: 'LabDog', status: 'open', booking_timing: 'scheduled', scheduled_for: new Date(Date.now() + 3 * 86400e3).toISOString(), selected_walker_id: W1.id }, prefer: 'return=minimal' })
    record('T05-service-recurring-occurrence-with-provider', field(recId, 'selected_walker_id') === W1.id && field(recId, 'dispatch_state') === 'queued' ? 'OK' : 'FAIL', `http ${r.status}`)
    psqlOk(L, `insert into public.dispatch_candidates (request_id, walker_id, rank) values ('${t1}', '${W1.id}', 1);`, { write: true })
    await http(L, 'POST', '/rest/v1/rpc/advance_dispatch_request', { ...svc, body: { p_request_id: t1, p_timeout_seconds: 60 } })
    const att = one(`select 'ROW:' || id from public.dispatch_attempts where request_id = '${t1}' and status = 'pending';`)
    record('T06-dispatch-creates-attempt', att !== 'NONE' ? 'OK' : 'FAIL')
    r = await http(L, 'POST', '/rest/v1/rpc/accept_dispatch_attempt', { ...svc, body: { p_request_id: t1, p_attempt_id: att, p_walker_id: W1.id } })
    record('T07-accept-dispatch-assigns-walker', field(t1, 'walker_id') === W1.id && field(t1, 'status') === 'accepted' ? 'OK' : 'FAIL', `http ${r.status}`)
    // Exact useWalkerFlow accept follow-up payload.
    r = await patch(W1, t1, { selected_walker_id: W1.id, walker_lat: 32.07, walker_lng: 34.79, last_location_update: new Date().toISOString(), dispatch_state: 'dispatched' }, `&walker_id=eq.${W1.id}`)
    record('T08-walker-accept-follow-up', field(t1, 'selected_walker_id') === W1.id && field(t1, 'walker_lat') === '32.07' ? 'OK' : 'FAIL', `http ${r.status}`)
    // Follow-up on an accepted booking whose selected_walker_id is not yet the walker (legacy row).
    const leg = randomUUID()
    const cT2 = await user('ownT2', 'client')
    psqlOk(L, ins(leg, cT2, { status: "'accepted'", walker_id: `'${W1.id}'` }), { write: true })
    r = await patch(W1, leg, { selected_walker_id: W1.id, dispatch_state: 'dispatched' }, `&walker_id=eq.${W1.id}`)
    record('T09-walker-accept-follow-up-records-self', field(leg, 'selected_walker_id') === W1.id ? 'OK' : 'FAIL', `http ${r.status}`)
    r = await http(L, 'PATCH', `/rest/v1/walk_requests?id=in.(${t1})`, { token: W1.token, body: { walker_lat: 32.071, walker_lng: 34.791, last_location_update: new Date().toISOString() }, prefer: 'return=minimal' })
    record('T10-walker-background-location', field(t1, 'walker_lat') === '32.071' ? 'OK' : 'FAIL', `http ${r.status}`)
    r = await patch(W1, t1, { provider_arrived_at: new Date().toISOString() }, `&walker_id=eq.${W1.id}`)
    const arrived = field(t1, 'provider_arrived_at') !== '<null>'
    r = await patch(cT, t1, { client_arrival_confirmed_at: new Date().toISOString() }, `&client_id=eq.${cT.id}`)
    record('T11-arrival-and-client-confirmation', arrived && field(t1, 'client_arrival_confirmed_at') !== '<null>' ? 'OK' : 'FAIL', `http ${r.status}`)
    r = await patch(W1, t1, { service_started_at: new Date().toISOString() }, `&walker_id=eq.${W1.id}`)
    r = await patch(W1, t1, { status: 'completed', service_completed_at: new Date().toISOString() }, `&walker_id=eq.${W1.id}`)
    record('T12-start-and-complete', field(t1, 'status') === 'completed' ? 'OK' : 'FAIL', `http ${r.status}`)
    r = await http(L, 'POST', '/rest/v1/ratings', { token: cT.token, body: { job_id: t1, from_user_id: cT.id, to_user_id: W1.id, rating: 5, review: 'lab' }, prefer: 'return=minimal' })
    record('T13-client-rates-assigned-walker', count(`public.ratings where job_id = '${t1}' and to_user_id = '${W1.id}'`) === '1' ? 'OK' : 'FAIL', `http ${r.status}`)
    r = await http(L, 'POST', '/rest/v1/walker_tips', { token: cT.token, body: { walk_request_id: t1, client_id: cT.id, walker_id: W1.id, amount: 500, currency: 'ILS', status: 'pending_payment' }, prefer: 'return=minimal' })
    record('T14-client-tips-assigned-walker', count(`public.walker_tips where walk_request_id = '${t1}'`) === '1' ? 'OK' : 'FAIL', `http ${r.status}`)
    const hist = await http(L, 'GET', `/rest/v1/walk_requests?select=id&walker_id=eq.${W1.id}&status=eq.completed`, { token: W1.token })
    const chist = await http(L, 'GET', `/rest/v1/walk_requests?select=id&client_id=eq.${cT.id}&status=eq.completed`, { token: cT.token })
    record('T15-history-provider-and-client', [hist, chist].every((h) => Array.isArray(h.json) && (h.json as Row[]).some((j) => j.id === t1)) ? 'OK' : 'FAIL')
    const own = randomUUID(); const cI = await user('ownIns', 'client')
    r = await http(L, 'POST', '/rest/v1/walk_requests', { token: cI.token, body: { id: own, client_id: cI.id, dog_name: 'LabDog', status: 'open', booking_timing: 'asap' }, prefer: 'return=minimal' })
    record('T16-client-creates-asap-booking', field(own, 'id') !== 'NONE' ? 'OK' : 'FAIL', `http ${r.status}`)
    const sch = randomUUID()
    r = await http(L, 'POST', '/rest/v1/walk_requests', { token: cI.token, body: { id: sch, client_id: cI.id, dog_name: 'LabDog', status: 'open', booking_timing: 'scheduled', scheduled_for: new Date(Date.now() + 2 * 86400e3).toISOString() }, prefer: 'return=minimal' })
    record('T17-client-creates-scheduled-booking', field(sch, 'dispatch_state') === 'queued' ? 'OK' : 'FAIL', `http ${r.status}`)
    // Unchanged ownership values in the payload (same-value writes) and an own-row upsert.
    r = await patch(cI, own, { client_id: cI.id, walker_id: null, selected_walker_id: null, notes: 'same-values' }, `&client_id=eq.${cI.id}`)
    record('T18-client-writes-unchanged-ownership-values', field(own, 'notes') === 'same-values' ? 'OK' : 'FAIL', `http ${r.status}`)
    r = await upsert(cI, { id: own, client_id: cI.id, dog_name: 'LabDog2' })
    record('T19-client-upserts-own-booking', field(own, 'dog_name') === 'LabDog2' ? 'OK' : 'FAIL', `http ${r.status}`)
    r = await patch(cI, sch, { status: 'cancelled' }, `&client_id=eq.${cI.id}`)
    record('T20-client-cancels-own-booking', field(sch, 'status') === 'cancelled' ? 'OK' : 'FAIL', `http ${r.status}`)
    // Server-side SQL paths (pg_cron / migrations run as postgres).
    const pg = randomUUID()
    const cT3 = await user('ownT3', 'client')
    psqlOk(L, ins(pg, cT3) + `\nupdate public.walk_requests set walker_id = '${W2.id}', selected_walker_id = '${W2.id}', status = 'accepted' where id = '${pg}';`, { write: true })
    record('T21-postgres-sql-assigns-walker', field(pg, 'walker_id') === W2.id ? 'OK' : 'FAIL')
    r = await http(L, 'POST', '/rest/v1/rpc/is_admin', { token: ADM.token, body: {} })
    record('T22-admin-identity-is-admin', r.json === true ? 'OK' : 'FAIL', `http ${r.status}`)
  })

  await t.test(`outcomes match expected/c1b-ownership-${mode}.txt`, () => assert.deepEqual(outcomes, expected(mode)))
  await t.test('no outbound integration calls were queued', () => assertIsolation(L))
})

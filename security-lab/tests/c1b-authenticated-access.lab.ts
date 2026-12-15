// Hotfix C1b (authenticated booking access) through the real local Postgres + PostgREST + Auth
// stack, synthetic users and bookings only. Runs only when REGLI_SECURITY_LAB_C1B=before|after
// (other runs skip it). The lab must be in the post-C1a state built from the post-C0
// production baseline (REGLI_SECURITY_LAB_MODE=after, C0 and C1a applied).
//   before: authenticated cross-tenant access reproduces (requires ALLOW_VULN_REPRO=1)
//   after:  providers only reach assigned bookings and pending unexpired offers; the overlap
//           RPC only answers for the caller (or admin / service); legitimate flows unchanged
// Every outcome is derived from database state (row contents before/after, rows returned),
// not from HTTP status alone. Cases run both over REST (real Auth JWTs through PostgREST)
// and directly in SQL as the authenticated role with JWT claims. The executed case IDs and
// outcomes must equal expected/c1b-<mode>.txt exactly.

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { LAB_ROOT, assertIsolation, http, lab as getLab, psql, psqlOk, rows, type Lab } from './_guard.ts'

type C1B = 'before' | 'after'
type Row = Record<string, unknown>
const PASSWORD = 'LocalOnly-Test-Pass-123!'

function c1bMode(): C1B | null {
  const m = process.env.REGLI_SECURITY_LAB_C1B
  if (m === undefined) return null
  assert.ok(m === 'before' || m === 'after', 'REGLI_SECURITY_LAB_C1B must be "before" or "after"')
  if (m === 'before') assert.equal(process.env.ALLOW_VULN_REPRO, '1', 'C1B before mode reproduces vulnerabilities; set ALLOW_VULN_REPRO=1')
  return m
}

// before = the broad walker UPDATE policy still exists.
export function c1bState(lab: Lab): C1B {
  const n = psqlOk(lab, "select count(*) from pg_policies where schemaname = 'public' and tablename = 'walk_requests' and policyname = 'Walkers can update walk requests';")
  return n === '1' ? 'before' : 'after'
}

function expectedOutcomes(mode: C1B): Record<string, string> {
  const text = readFileSync(join(LAB_ROOT, 'expected', `c1b-${mode}.txt`), 'utf8')
  const m: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const l = line.trim()
    if (!l || l.startsWith('#')) continue
    const i = l.indexOf(' ')
    m[l.slice(0, i)] = l.slice(i + 1).trim()
  }
  return m
}

test('Hotfix C1b authenticated booking access (database + REST)', async (t) => {
  const mode = c1bMode()
  if (!mode) { t.skip('C1b suite not enabled (set REGLI_SECURITY_LAB_C1B=before|after)'); return }
  const lab = await getLab(t)
  if (!lab) return
  const L: Lab = lab
  assert.equal(L.mode, 'after', 'C1b runs on the post-C0 baseline (REGLI_SECURITY_LAB_MODE=after)')
  assert.equal(psqlOk(L, "select has_function_privilege('anon', 'public.find_client_booking_overlaps(uuid,timestamptz,integer)', 'EXECUTE');"), 'f', 'C1b runs on the post-C1a state')
  assert.equal(c1bState(L), mode, `lab database is not in the C1b ${mode} state`)

  const RUN = `c1b${mode}${Date.now()}`
  const MARK = `c1blab${randomUUID().slice(0, 8)}`
  const outcomes: Record<string, string> = {}
  const record = (id: string, outcome: string, detail = '') => {
    assert.equal(outcomes[id], undefined, `duplicate case ${id}`)
    outcomes[id] = outcome
    t.diagnostic(`${id} ${outcome}${detail ? ` (${detail})` : ''}`)
  }
  const svcOpts = { token: L.service, apikey: L.service }
  const sqlw = (s: string) => psqlOk(L, s, { write: true })
  const one = (s: string) => {
    const out = rows(psqlOk(L, s)).filter((x) => x.startsWith('ROW:'))
    return out.length ? out[0].slice(4) : 'NONE'
  }

  type User = { id: string; token: string }
  async function user(tag: string, role: 'client' | 'walker' | 'admin'): Promise<User> {
    const email = `${tag}.${RUN}@lab.invalid`
    const r = await http(L, 'POST', '/auth/v1/signup', { body: { email, password: PASSWORD } })
    assert.equal(r.status, 200, `signup ${tag}: ${r.status}`)
    const j = r.json as { access_token: string; user: { id: string } }
    const p = await http(L, 'POST', '/rest/v1/profiles?on_conflict=id', {
      ...svcOpts, body: { id: j.user.id, email, full_name: `Lab ${tag}`, role, is_admin: role === 'admin' }, prefer: 'resolution=merge-duplicates',
    })
    assert.ok(p.status < 300, `profile ${tag}: ${p.status}`)
    return { id: j.user.id, token: j.access_token }
  }

  // ------------------------------------------------------------------ synthetic data
  // One client per active booking (idx_walk_requests_one_active_per_client), one pending
  // attempt per booking (uq_dispatch_attempts_single_pending_per_request).
  const names = ['openPaid', 'openAuth', 'sched', 'otherAssigned', 'claim', 'claim2', 'reassign', 'reclient', 'stale',
    'expired', 'historic', 'rejected', 'takenOffer', 'offerClaim', 'overlap', 'own', 'insertOwn', 'cancel', 'assigned',
    'offered', 'dispatch', 'done', 'autoDispatch', 'retained', 'finWalker', 'finClient'] as const
  const C = {} as Record<(typeof names)[number], User>
  for (const n of names) C[n] = await user(`c${n}`, 'client')
  const W1 = await user('walker1', 'walker') // assigned provider
  const W2 = await user('walker2', 'walker') // unrelated provider / offered provider
  const W3 = await user('walker3', 'walker') // dispatch provider
  const W4 = await user('walker4', 'walker') // stale / expired / historical provider
  const ADM = await user('admin', 'admin')
  const attacker = await user('attacker', 'client') // plain client-role user

  const id = () => randomUUID()
  const R = Object.fromEntries(names.filter((n) => n !== 'insertOwn').map((n) => [n, id()])) as Record<Exclude<(typeof names)[number], 'insertOwn'>, string>
  const SECRET = (rid: string) => `pi_${MARK}_${rid.slice(0, 8)}_secret_${MARK}`
  const ins = (rid: string, client: User, cols: Record<string, string>) => {
    const base: Record<string, string> = {
      id: `'${rid}'`, client_id: `'${client.id}'`, dog_name: "'LabDog'", location: "'Lab St 1'", address: "'Lab St 1, Apt 2'",
      notes: `'${MARK} gate code'`, user_lat: '32.08', user_lng: '34.78', price: '50', amount: '5000', currency: "'ils'",
      stripe_payment_intent_id: `'pi_${MARK}_${rid.slice(0, 8)}'`, stripe_client_secret: `'${SECRET(rid)}'`,
      status: "'open'", booking_timing: "'asap'", payment_status: "'authorized'", ...cols,
    }
    return `insert into public.walk_requests (${Object.keys(base).join(', ')}) values (${Object.values(base).join(', ')});`
  }
  const sched = { booking_timing: "'scheduled'", scheduled_for: "now() + interval '2 days'", dispatch_ready_at: "now() + interval '2 days' - interval '30 minutes'", dispatch_state: "'queued'" }
  const accepted = (w: User) => ({ status: "'accepted'", payment_status: "'paid'", walker_id: `'${w.id}'`, selected_walker_id: `'${w.id}'` })
  const attempt = (rid: string, w: User, status: string, expires: string, no = 1) =>
    `('${rid}', '${w.id}', ${no}, ${no}, '${status}', ${expires})`
  sqlw([
    ins(R.openPaid, C.openPaid, { payment_status: "'paid'" }),
    ins(R.openAuth, C.openAuth, {}),
    ins(R.sched, C.sched, sched),
    ins(R.otherAssigned, C.otherAssigned, accepted(W3)),
    ins(R.claim, C.claim, {}),
    ins(R.claim2, C.claim2, { payment_status: "'paid'" }),
    ins(R.reassign, C.reassign, accepted(W1)),
    ins(R.reclient, C.reclient, accepted(W1)),
    // client chose W4 at booking time; dispatch assigned W3 (selected_walker_id never cleared)
    ins(R.stale, C.stale, { ...accepted(W3), selected_walker_id: `'${W4.id}'` }),
    ins(R.expired, C.expired, {}),
    ins(R.historic, C.historic, accepted(W3)),
    ins(R.rejected, C.rejected, {}),
    ins(R.takenOffer, C.takenOffer, accepted(W3)),
    ins(R.offerClaim, C.offerClaim, {}),
    ins(R.overlap, C.overlap, sched),
    ins(R.own, C.own, { payment_status: "'unpaid'" }),
    ins(R.cancel, C.cancel, {}),
    ins(R.assigned, C.assigned, accepted(W1)),
    ins(R.offered, C.offered, {}),
    ins(R.dispatch, C.dispatch, {}),
    ins(R.done, C.done, { status: "'completed'", payment_status: "'paid'", walker_id: `'${W1.id}'` }),
    ins(R.autoDispatch, C.autoDispatch, { ...sched, ...accepted(W1) }),
    ins(R.retained, C.retained, {}),
    ins(R.finWalker, C.finWalker, accepted(W1)),
    ins(R.finClient, C.finClient, {}),
    `insert into public.dispatch_candidates (request_id, walker_id, rank) values
       ('${R.offered}', '${W2.id}', 1), ('${R.dispatch}', '${W3.id}', 1), ('${R.expired}', '${W4.id}', 1),
       ('${R.historic}', '${W4.id}', 1), ('${R.rejected}', '${W4.id}', 1), ('${R.takenOffer}', '${W2.id}', 1),
       ('${R.offerClaim}', '${W2.id}', 1), ('${R.retained}', '${W4.id}', 1);`,
    `insert into public.dispatch_attempts (request_id, walker_id, rank, attempt_no, status, expires_at) values
       ${attempt(R.offered, W2, 'pending', "now() + interval '10 minutes'")},
       ${attempt(R.expired, W4, 'pending', "now() - interval '1 minute'")},
       ${attempt(R.historic, W4, 'accepted', "now() - interval '1 day'")},
       ${attempt(R.rejected, W4, 'rejected', "now() + interval '10 minutes'")},
       ${attempt(R.takenOffer, W2, 'pending', "now() + interval '10 minutes'")},
       ${attempt(R.offerClaim, W2, 'pending', "now() + interval '10 minutes'")},
       ${attempt(R.retained, W4, 'pending', "now() + interval '10 minutes'")};`,
  ].join('\n'))

  const ALL = Object.values(R)
  const idList = ALL.map((x) => `'${x}'`).join(', ')
  const pick = (json: unknown, ids: string[]) => (Array.isArray(json) ? (json as Row[]).filter((r) => ids.includes(r.id as string)) : [])
  const field = (rid: string, col: string) => one(`select 'ROW:' || coalesce(${col}::text, '<null>') from public.walk_requests where id = '${rid}';`)
  const rowHash = (rid: string) => one(`select 'ROW:' || md5(t::text) from public.walk_requests t where id = '${rid}';`)
  const exists = (rid: string) => one(`select 'ROW:' || count(*) from public.walk_requests where id = '${rid}';`) === '1'
  const dbSnapshot = () => one(`select 'ROW:' || (select count(*) from public.walk_requests) || ':' ||
      (select count(*) from public.dispatch_attempts) || ':' || (select count(*) from public.dispatch_candidates) || ':' ||
      coalesce((select md5(string_agg(t::text, '|' order by t.id)) from public.walk_requests t where t.id in (${idList})), '-') || ':' ||
      coalesce((select md5(string_agg(a::text, '|' order by a.id)) from public.dispatch_attempts a where a.request_id in (${idList})), '-');`)
  const readOutcome = (status: number, json: unknown, ids: string[]) => {
    const got = pick(json, ids)
    if (got.length > 0) {
      const sensitive = got.filter((r) => r.stripe_client_secret || r.address || r.user_lat != null).length
      return { o: 'LEAK', d: `http ${status}; rows=${got.length}; with address/location/secret=${sensitive}` }
    }
    return { o: status >= 400 ? 'DENIED' : 'EMPTY', d: `http ${status}` }
  }
  const SENSITIVE = 'id,client_id,address,location,user_lat,user_lng,notes,price,stripe_client_secret'
  const getRows = (u: User, ids: string[]) => http(L, 'GET', `/rest/v1/walk_requests?select=${SENSITIVE}&id=in.(${ids.join(',')})`, { token: u.token })
  const patch = (u: User, rid: string, body: Row, extra = '', prefer = 'return=minimal') =>
    http(L, 'PATCH', `/rest/v1/walk_requests?id=eq.${rid}${extra}`, { token: u.token, body, prefer })
  // SQL as the authenticated role with the user's JWT claims (rolled back).
  const asUser = (u: User, body: string) => psql(L, `begin; set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"${u.id}","role":"authenticated"}', true);
${body}
rollback;`, { write: true })
  const sqlCount = (u: User, where: string) => {
    const r = asUser(u, `select 'ROW:' || count(*) from public.walk_requests where ${where};`)
    assert.equal(r.code, 0, r.stderr.slice(0, 300))
    return Number(rows(r.stdout).find((l) => l.startsWith('ROW:'))?.slice(4) ?? -1)
  }
  const future = new Date(Date.now() + 2 * 864e5).toISOString()

  const s0 = dbSnapshot()

  // ------------------------------------------------------------------ unauthorized (REST)
  await t.test('U unauthorized authenticated access (REST)', async () => {
    const unrelated = [R.openPaid, R.openAuth, R.sched, R.otherAssigned, R.done]
    let r = await http(L, 'GET', `/rest/v1/walk_requests?select=${SENSITIVE}`, { token: W2.token })
    let x = readOutcome(r.status, r.json, unrelated); record('U01-walker-lists-unrelated-bookings', x.o, x.d)

    r = await getRows(W2, [R.otherAssigned])
    x = readOutcome(r.status, r.json, [R.otherAssigned]); record('U02-walker-reads-booking-of-another-walker', x.o, x.d)

    r = await http(L, 'GET', `/rest/v1/walk_requests?select=${SENSITIVE}`, { token: attacker.token })
    x = readOutcome(r.status, r.json, unrelated); record('U03-client-lists-open-paid-bookings', x.o, x.d)

    let before = rowHash(R.sched)
    r = await patch(W2, R.sched, { price: 1 })
    record('U04-walker-edits-unrelated-booking', before === rowHash(R.sched) ? 'UNCHANGED' : 'MODIFIED', `http ${r.status}`)

    before = rowHash(R.otherAssigned)
    r = await patch(W2, R.otherAssigned, { walker_lat: 1, walker_lng: 1, notes: `${MARK}-attack` })
    record('U05-walker-edits-booking-of-another-walker', before === rowHash(R.otherAssigned) ? 'UNCHANGED' : 'MODIFIED', `http ${r.status}`)

    r = await patch(attacker, R.claim, { walker_id: attacker.id, status: 'accepted' })
    record('U06-client-claims-open-booking', field(R.claim, 'walker_id') === attacker.id ? 'MODIFIED' : 'UNCHANGED', `http ${r.status}`)

    r = await patch(W2, R.claim2, { walker_id: W2.id, status: 'accepted' }, '', 'return=representation')
    record('U07-walker-claims-open-paid-booking-outside-dispatch', field(R.claim2, 'walker_id') === W2.id ? 'MODIFIED' : 'UNCHANGED', `http ${r.status}`)

    r = await patch(W1, R.reassign, { walker_id: W2.id }, `&walker_id=eq.${W1.id}`)
    record('U08-assigned-walker-reassigns-booking', field(R.reassign, 'walker_id') === W1.id ? 'UNCHANGED' : 'MODIFIED', `http ${r.status}`)

    r = await getRows(W4, [R.stale])
    x = readOutcome(r.status, r.json, [R.stale]); record('U10-stale-selected-walker-reads-booking', x.o, x.d)
    before = rowHash(R.stale)
    r = await patch(W4, R.stale, { notes: `${MARK}-attack` })
    record('U11-stale-selected-walker-edits-booking', before === rowHash(R.stale) ? 'UNCHANGED' : 'MODIFIED', `http ${r.status}`)

    r = await getRows(W4, [R.expired])
    x = readOutcome(r.status, r.json, [R.expired]); record('U12-expired-offer-reads-booking', x.o, x.d)
    r = await getRows(W4, [R.historic])
    x = readOutcome(r.status, r.json, [R.historic]); record('U13-historical-accepted-attempt-reads-booking', x.o, x.d)
    r = await getRows(W4, [R.rejected])
    x = readOutcome(r.status, r.json, [R.rejected]); record('U14-rejected-attempt-reads-booking', x.o, x.d)
    r = await getRows(W2, [R.takenOffer])
    x = readOutcome(r.status, r.json, [R.takenOffer]); record('U15-pending-offer-on-assigned-booking-reads', x.o, x.d)

    r = await patch(W2, R.offerClaim, { walker_id: W2.id, status: 'accepted' })
    record('U16-offered-walker-claims-by-patch', field(R.offerClaim, 'walker_id') === W2.id ? 'MODIFIED' : 'UNCHANGED', `http ${r.status}`)

    r = await http(L, 'POST', '/rest/v1/rpc/find_client_booking_overlaps', {
      token: attacker.token, body: { p_client_id: C.overlap.id, p_scheduled_for: future, p_window_minutes: 120 },
    })
    record('U17-client-overlap-rpc-other-client', Array.isArray(r.json) && r.json.length > 0 ? 'LEAK' : r.status >= 400 ? 'DENIED' : 'EMPTY', `http ${r.status}`)
    r = await http(L, 'POST', '/rest/v1/rpc/find_client_booking_overlaps', {
      token: W2.token, body: { p_client_id: C.overlap.id, p_scheduled_for: future, p_window_minutes: 120 },
    })
    record('U18-walker-overlap-rpc-other-client', Array.isArray(r.json) && r.json.length > 0 ? 'LEAK' : r.status >= 400 ? 'DENIED' : 'EMPTY', `http ${r.status}`)

    // Role switching is still possible (C2), but must no longer grant booking access.
    r = await http(L, 'PATCH', `/rest/v1/profiles?id=eq.${attacker.id}`, { token: attacker.token, body: { role: 'walker' }, prefer: 'return=minimal' })
    const switched = one(`select 'ROW:' || role from public.profiles where id = '${attacker.id}';`) === 'walker'
    r = await http(L, 'GET', `/rest/v1/walk_requests?select=${SENSITIVE}`, { token: attacker.token })
    x = readOutcome(r.status, r.json, [...unrelated, R.stale, R.historic])
    record('U19-role-switch-then-reads-bookings', `${switched ? 'SWITCHED' : 'NOSWITCH'}+${x.o}`, x.d)
    before = rowHash(R.sched)
    r = await patch(attacker, R.sched, { price: 2 })
    record('U20-role-switch-then-edits-booking', before === rowHash(R.sched) ? 'UNCHANGED' : 'MODIFIED', `http ${r.status}`)
    sqlw(`update public.profiles set role = 'client' where id = '${attacker.id}';`)

    // Dispatch tables: no forged offers, no extended offers, no cross-walker visibility.
    r = await http(L, 'POST', '/rest/v1/dispatch_attempts', {
      token: W2.token, body: { request_id: R.openAuth, walker_id: W2.id, rank: 1, attempt_no: 1, status: 'pending', expires_at: future }, prefer: 'return=minimal',
    })
    const forged = one(`select 'ROW:' || count(*) from public.dispatch_attempts where request_id = '${R.openAuth}';`)
    record('U21-walker-forges-dispatch-attempt', forged === '0' ? 'NOT_INSERTED' : 'INSERTED', `http ${r.status}`)
    r = await http(L, 'POST', '/rest/v1/dispatch_candidates', {
      token: W2.token, body: { request_id: R.openAuth, walker_id: W2.id, rank: 1 }, prefer: 'return=minimal',
    })
    const cand = one(`select 'ROW:' || count(*) from public.dispatch_candidates where request_id = '${R.openAuth}';`)
    record('U22-walker-forges-dispatch-candidate', cand === '0' ? 'NOT_INSERTED' : 'INSERTED', `http ${r.status}`)
    before = one(`select 'ROW:' || expires_at::text || status::text from public.dispatch_attempts where request_id = '${R.expired}';`)
    r = await http(L, 'PATCH', `/rest/v1/dispatch_attempts?request_id=eq.${R.expired}`, { token: W4.token, body: { expires_at: future }, prefer: 'return=minimal' })
    record('U23-walker-extends-own-expired-offer', before === one(`select 'ROW:' || expires_at::text || status::text from public.dispatch_attempts where request_id = '${R.expired}';`) ? 'UNCHANGED' : 'MODIFIED', `http ${r.status}`)
    r = await http(L, 'GET', `/rest/v1/dispatch_attempts?select=id,request_id,walker_id&request_id=in.(${R.offered},${R.retained})`, { token: W3.token })
    record('U24-walker-reads-other-walkers-attempts', Array.isArray(r.json) && r.json.length > 0 ? 'LEAK' : 'EMPTY', `http ${r.status}`)
    r = await http(L, 'GET', '/rest/v1/active_dispatch_offers?select=request_id,walker_id', { token: W3.token })
    record('U25-walker-reads-other-walkers-offers-view', Array.isArray(r.json) && (r.json as Row[]).some((o) => [R.offered, R.retained, R.takenOffer].includes(o.request_id as string)) ? 'LEAK' : 'EMPTY', `http ${r.status}`)
    r = await http(L, 'DELETE', `/rest/v1/walk_requests?id=eq.${R.openAuth}`, { token: W2.token, prefer: 'return=minimal' })
    record('U26-walker-deletes-booking', exists(R.openAuth) ? 'UNCHANGED' : 'DELETED', `http ${r.status}`)
    // Embedded reads through a related table must not reveal bookings either.
    r = await http(L, 'GET', `/rest/v1/dispatch_attempts?select=request_id,walk_requests(${SENSITIVE})&request_id=eq.${R.historic}`, { token: W4.token })
    const emb = Array.isArray(r.json) ? (r.json as Row[]).filter((a) => a.walk_requests).length : 0
    record('U27-historical-attempt-embeds-booking', emb > 0 ? 'LEAK' : 'EMPTY', `http ${r.status}`)
  })

  // ------------------------------------------------------------------ unauthorized (SQL)
  await t.test('S unauthorized authenticated access (SQL, authenticated role + JWT claims)', () => {
    const unrelated = [R.openPaid, R.openAuth, R.sched, R.otherAssigned, R.done].map((x) => `'${x}'`).join(', ')
    record('S01-sql-walker-reads-unrelated', sqlCount(W2, `id in (${unrelated})`) > 0 ? 'LEAK' : 'EMPTY')
    record('S02-sql-client-reads-open-bookings', sqlCount(attacker, `id in (${unrelated})`) > 0 ? 'LEAK' : 'EMPTY')
    record('S03-sql-stale-expired-historic', sqlCount(W4, `id in ('${R.stale}', '${R.expired}', '${R.historic}', '${R.rejected}')`) > 0 ? 'LEAK' : 'EMPTY')
    let r = asUser(W2, `with u as (update public.walk_requests set price = 3 where id in (${unrelated}) returning 1) select 'ROW:' || count(*) from u;`)
    const upd = r.code === 0 ? Number(rows(r.stdout).find((l) => l.startsWith('ROW:'))?.slice(4) ?? 0) : 0
    record('S04-sql-walker-updates-unrelated', upd > 0 ? 'MODIFIED' : 'UNCHANGED', r.code === 0 ? '' : r.stderr.split('\n')[0])
    const updCount = (u: User, set: string, rid: string) => {
      const q = asUser(u, `with u as (update public.walk_requests set ${set} where id = '${rid}' returning 1) select 'ROW:' || count(*) from u;`)
      const n = q.code === 0 ? Number(rows(q.stdout).find((l) => l.startsWith('ROW:'))?.slice(4) ?? 0) : 0
      return { o: n > 0 ? 'MODIFIED' : 'UNCHANGED', d: q.code === 0 ? `rows=${n}` : q.stderr.split('\n')[0] }
    }
    let u = updCount(W2, `walker_id = '${W2.id}', status = 'accepted'`, R.offerClaim)
    record('S05-sql-offered-walker-claims-open-booking', u.o, u.d)
    u = updCount(W1, `walker_id = '${W2.id}'`, R.reclient)
    record('S06-sql-assigned-walker-reassigns', u.o, u.d)
    r = asUser(attacker, `select 'ROW:' || count(*) from public.find_client_booking_overlaps('${C.overlap.id}', '${future}', 120);`)
    record('S07-sql-overlap-other-client', r.code !== 0 ? (/42501|not allowed/.test(r.stderr) ? 'DENIED' : 'ERROR') : Number(rows(r.stdout).find((l) => l.startsWith('ROW:'))?.slice(4) ?? 0) > 0 ? 'LEAK' : 'EMPTY')
    // anon in SQL (defence in depth, unchanged from C1a)
    r = psql(L, `begin; set local role anon; select set_config('request.jwt.claims', '{"role":"anon"}', true);
select 'ROW:' || count(*) from public.find_client_booking_overlaps('${C.overlap.id}', '${future}', 120); rollback;`)
    record('S08-sql-anon-overlap', r.code !== 0 && /permission denied/.test(r.stderr) ? 'DENIED' : 'NOT_DENIED')
    // No unauthorized database change from the U and S phases (bookings + dispatch rows).
    record('S09-attacker-phases-db-diff', s0 === dbSnapshot() ? 'UNCHANGED' : 'CHANGED')
  })

  // ------------------------------------------------------------------ integrity boundary
  // F01/F02 (booking relationship: client_id, walker_id, selected_walker_id) are contained by
  // the C1b ownership guard: MODIFIED before, UNCHANGED after (full matrix in
  // c1b-ownership.lab.ts). F03-F05 (financial and lifecycle columns) are NOT part of C1b and
  // stay MODIFIED after C1b: remaining risk, fixed by C2.
  await t.test('F ownership (C1b guard) and financial / lifecycle integrity boundary (C2 scope)', async () => {
    let r = await patch(W1, R.reclient, { client_id: attacker.id }, `&walker_id=eq.${W1.id}`)
    record('F01-assigned-walker-rewrites-client', field(R.reclient, 'client_id') === C.reclient.id ? 'UNCHANGED' : 'MODIFIED', `http ${r.status}`)
    r = await patch(C.finClient, R.finClient, { walker_id: W2.id, selected_walker_id: W2.id }, `&client_id=eq.${C.finClient.id}`)
    record('F02-client-assigns-own-booking-to-any-walker', field(R.finClient, 'walker_id') === W2.id ? 'MODIFIED' : 'UNCHANGED', `http ${r.status}`)
    sqlw(`update public.walk_requests set walker_id = null, selected_walker_id = null where id = '${R.finClient}';`)
    r = await patch(C.finClient, R.finClient, { price: 1, payment_status: 'paid' }, `&client_id=eq.${C.finClient.id}`)
    record('F03-client-edits-own-price-and-payment-status', Number(field(R.finClient, 'price')) === 1 ? 'MODIFIED' : 'UNCHANGED', `http ${r.status}`)
    r = await patch(W1, R.finWalker, { price: 999, walker_earnings: 999, payment_status: 'paid' }, `&walker_id=eq.${W1.id}`)
    record('F04-assigned-walker-edits-financial-columns', Number(field(R.finWalker, 'price')) === 999 ? 'MODIFIED' : 'UNCHANGED', `http ${r.status}`)
    r = await patch(W1, R.finWalker, { status: 'completed' }, `&walker_id=eq.${W1.id}`)
    record('F05-assigned-walker-sets-lifecycle-status', field(R.finWalker, 'status') === 'completed' ? 'MODIFIED' : 'UNCHANGED', `http ${r.status}`)
  })

  // ------------------------------------------------------------------ legitimate flows
  await t.test('L legitimate app flows', async () => {
    const okRows = (json: unknown, rid: string) => pick(json, [rid]).length === 1
    const ok = (b: boolean) => (b ? 'OK' : 'FAIL')
    const at = (status: number) => `http ${status}`
    const ts = new Date().toISOString()

    // Client (useClientFlow / ClientDashboard)
    let r = await http(L, 'GET', `/rest/v1/walk_requests?select=${SENSITIVE}&client_id=eq.${C.own.id}&status=in.(awaiting_payment,open,accepted)`, { token: C.own.token })
    record('L01-client-reads-own-active-booking', ok(okRows(r.json, R.own)), at(r.status))
    const newId = id()
    r = await http(L, 'POST', '/rest/v1/walk_requests', {
      token: C.insertOwn.token, body: { id: newId, client_id: C.insertOwn.id, dog_name: 'LabDog', status: 'open', booking_timing: 'asap', price: 50 }, prefer: 'return=representation',
    })
    record('L02-client-creates-own-booking', ok(exists(newId) && okRows(r.json, newId)), at(r.status))
    r = await http(L, 'POST', '/rest/v1/rpc/find_client_booking_overlaps', {
      token: C.overlap.token, body: { p_client_id: C.overlap.id, p_scheduled_for: future, p_window_minutes: 120 },
    })
    record('L03-client-overlap-check-own', ok(r.status === 200 && Array.isArray(r.json) && r.json.length === 1 && (r.json as Row[])[0].request_id === R.overlap), at(r.status))
    r = await http(L, 'POST', '/rest/v1/rpc/find_client_booking_overlaps', {
      token: C.overlap.token, body: { p_client_id: C.overlap.id, p_scheduled_for: new Date(Date.now() + 9 * 864e5).toISOString(), p_window_minutes: 60 },
    })
    record('L04-client-overlap-check-own-no-conflict', ok(r.status === 200 && Array.isArray(r.json) && r.json.length === 0), at(r.status))
    r = await patch(C.cancel, R.cancel, { status: 'cancelled', smart_dispatch_state: 'cancelled', dispatch_state: 'cancelled' },
      `&client_id=eq.${C.cancel.id}&status=in.(awaiting_payment,open)`, 'return=representation')
    record('L05-client-cancels-own-booking', ok(field(R.cancel, 'status') === 'cancelled'), at(r.status))

    // Offers: pending unexpired attempt for the provider (useWalkerFlow offer refresh).
    r = await http(L, 'GET', '/rest/v1/active_dispatch_offers?select=id,request_id,status', { token: W2.token })
    record('L06-offered-walker-active-offers-view', ok(Array.isArray(r.json) && (r.json as Row[]).some((o) => o.request_id === R.offered)), at(r.status))
    r = await http(L, 'GET', `/rest/v1/walk_requests?select=${SENSITIVE},status&id=in.(${R.offered})&status=in.(open,accepted)`, { token: W2.token })
    record('L07-offered-walker-reads-offer-details', ok(okRows(r.json, R.offered)), at(r.status))
    r = await http(L, 'GET', `/rest/v1/dispatch_attempts?select=id,request_id,status&request_id=eq.${R.offered}`, { token: W2.token })
    record('L08-offered-walker-reads-own-attempt', ok(Array.isArray(r.json) && r.json.length === 1), at(r.status))

    // ASAP dispatch through the service-role RPCs, then the provider reads the offer and,
    // after accept-dispatch, the assigned job; then the accept follow-up update.
    r = await http(L, 'POST', '/rest/v1/rpc/advance_dispatch_request', { ...svcOpts, body: { p_request_id: R.dispatch, p_timeout_seconds: 60 } })
    const att = one(`select 'ROW:' || id from public.dispatch_attempts where request_id = '${R.dispatch}' and status = 'pending' and walker_id = '${W3.id}';`)
    record('L09-service-dispatch-creates-attempt', ok(r.status === 200 && att !== 'NONE'), at(r.status))
    r = await getRows(W3, [R.dispatch])
    record('L10-dispatched-walker-reads-new-offer', ok(okRows(r.json, R.dispatch)), at(r.status))
    r = await http(L, 'POST', '/rest/v1/rpc/accept_dispatch_attempt', { ...svcOpts, body: { p_request_id: R.dispatch, p_attempt_id: att, p_walker_id: W3.id } })
    record('L11-service-accept-assigns-walker', ok(r.status === 200 && field(R.dispatch, 'walker_id') === W3.id && field(R.dispatch, 'status') === 'accepted'), at(r.status))
    r = await http(L, 'GET', `/rest/v1/walk_requests?select=${SENSITIVE}&walker_id=eq.${W3.id}`, { token: W3.token })
    record('L12-assigned-walker-reads-new-job', ok(okRows(r.json, R.dispatch)), at(r.status))
    r = await patch(W3, R.dispatch, { selected_walker_id: W3.id, dispatch_state: 'dispatched', walker_lat: 32.2, walker_lng: 34.9, last_location_update: ts }, `&walker_id=eq.${W3.id}`)
    record('L13-walker-accept-follow-up-update', ok(field(R.dispatch, 'dispatch_state') === 'dispatched' && field(R.dispatch, 'selected_walker_id') === W3.id), at(r.status))

    // Assigned job lifecycle (useWalkerFlow / useWalkerTracking / useClientFlow)
    r = await patch(W1, R.assigned, { walker_lat: 32.1, walker_lng: 34.8, last_location_update: ts }, `&walker_id=eq.${W1.id}&status=eq.accepted`)
    record('L14-walker-tracking-update', ok(field(R.assigned, 'walker_lat') === '32.1'), at(r.status))
    r = await http(L, 'PATCH', `/rest/v1/walk_requests?id=in.(${R.assigned})`, { token: W1.token, body: { walker_lat: 32.11, walker_lng: 34.81, last_location_update: ts }, prefer: 'return=minimal' })
    record('L15-walker-background-location-update', ok(field(R.assigned, 'walker_lat') === '32.11'), at(r.status))
    r = await http(L, 'GET', `/rest/v1/walk_requests?select=walker_lat,walker_lng,last_location_update,status,booking_timing,dispatch_state&id=eq.${R.assigned}`, { token: C.assigned.token })
    record('L16-client-sees-tracking', ok(Array.isArray(r.json) && (r.json as Row[])[0]?.walker_lat === 32.11), at(r.status))
    r = await patch(W1, R.assigned, { provider_arrived_at: ts }, `&walker_id=eq.${W1.id}&status=eq.accepted`, 'return=representation')
    record('L17-walker-arrives', ok(field(R.assigned, 'provider_arrived_at') !== '<null>'), at(r.status))
    r = await patch(C.assigned, R.assigned, { client_arrival_confirmed_at: ts },
      `&client_id=eq.${C.assigned.id}&status=eq.accepted&provider_arrived_at=not.is.null&client_arrival_confirmed_at=is.null`, 'return=representation')
    record('L18-client-confirms-arrival', ok(field(R.assigned, 'client_arrival_confirmed_at') !== '<null>'), at(r.status))
    r = await http(L, 'GET', `/rest/v1/walk_requests?select=id,notes,client_id,service_started_at,walker_id&id=eq.${R.assigned}`, { token: W1.token })
    const issueRead = okRows(r.json, R.assigned)
    r = await patch(W1, R.assigned, { notes: `${MARK} gate code [SYSTEM:PROVIDER_ISSUE]` })
    record('L19-walker-reports-issue', ok(issueRead && field(R.assigned, 'notes').endsWith('[SYSTEM:PROVIDER_ISSUE]')), at(r.status))
    r = await patch(C.assigned, R.assigned, { notes: `${MARK} gate code [SYSTEM:PROVIDER_ISSUE] client note` }, `&client_id=eq.${C.assigned.id}&status=eq.accepted`, 'return=representation')
    record('L20-client-updates-own-notes', ok(field(R.assigned, 'notes').endsWith('client note')), at(r.status))
    r = await patch(W1, R.assigned, { service_started_at: ts }, `&walker_id=eq.${W1.id}&status=eq.accepted`)
    record('L21-walker-starts-service', ok(field(R.assigned, 'service_started_at') !== '<null>'), at(r.status))
    r = await patch(W1, R.assigned, { service_completed_at: ts }, `&walker_id=eq.${W1.id}&status=eq.accepted&service_started_at=not.is.null`)
    record('L22-walker-completes-service', ok(field(R.assigned, 'service_completed_at') !== '<null>'), at(r.status))
    r = await http(L, 'PATCH', `/rest/v1/walk_requests?id=eq.${R.assigned}`, { ...svcOpts, body: { status: 'completed' }, prefer: 'return=minimal' })
    record('L23-service-marks-completed', ok(field(R.assigned, 'status') === 'completed'), at(r.status))

    // Scheduled job auto-dispatch by the assigned provider (useWalkerFlow, returns the row).
    r = await patch(W1, R.autoDispatch, { dispatch_state: 'dispatched' },
      `&walker_id=eq.${W1.id}&status=eq.accepted&booking_timing=eq.scheduled&dispatch_state=eq.queued&select=id,client_id,walker_id,dog_name`, 'return=representation')
    // (dispatch_state itself is recomputed by trg_walk_request_scheduler_defaults from
    // dispatch_ready_at; the case checks that the provider's update is permitted and returned.)
    record('L24-walker-scheduled-auto-dispatch', ok(r.status === 200 && okRows(r.json, R.autoDispatch)), at(r.status))

    // Ratings, tips, notifications (policies that check participation through walk_requests)
    r = await http(L, 'POST', '/rest/v1/ratings', { token: C.assigned.token, body: { job_id: R.assigned, from_user_id: C.assigned.id, to_user_id: W1.id, rating: 5 }, prefer: 'return=minimal' })
    record('L25-client-rates-walker', ok(one(`select 'ROW:' || count(*) from public.ratings where job_id = '${R.assigned}' and from_user_id = '${C.assigned.id}';`) === '1'), at(r.status))
    r = await http(L, 'POST', '/rest/v1/ratings', { token: W1.token, body: { job_id: R.assigned, from_user_id: W1.id, to_user_id: C.assigned.id, rating: 5 }, prefer: 'return=minimal' })
    record('L26-walker-rates-client', ok(one(`select 'ROW:' || count(*) from public.ratings where job_id = '${R.assigned}' and from_user_id = '${W1.id}';`) === '1'), at(r.status))
    r = await http(L, 'POST', '/rest/v1/walker_tips', { token: C.done.token, body: { walk_request_id: R.done, client_id: C.done.id, walker_id: W1.id, amount: 1000, currency: 'ILS', status: 'pending_payment' }, prefer: 'return=minimal' })
    record('L27-client-tips-walker', ok(one(`select 'ROW:' || count(*) from public.walker_tips where walk_request_id = '${R.done}';`) === '1'), at(r.status))
    r = await http(L, 'POST', '/rest/v1/notifications', { token: W3.token, body: { user_id: C.dispatch.id, type: 'lab', title: 'Lab', message: `${MARK}`, related_job_id: R.dispatch }, prefer: 'return=minimal' })
    record('L28-walker-notifies-client-of-assigned-job', ok(one(`select 'ROW:' || count(*) from public.notifications where related_job_id = '${R.dispatch}' and user_id = '${C.dispatch.id}';`) === '1'), at(r.status))
    r = await http(L, 'POST', '/rest/v1/notifications', { token: W2.token, body: { user_id: C.sched.id, type: 'lab', title: 'Lab', message: `${MARK}`, related_job_id: R.sched }, prefer: 'return=minimal' })
    // Pre-existing, outside C1b: policy "Allow inserts for authenticated users" lets any
    // signed-in user insert a notification for any user (recorded, not changed here).
    record('N01-unrelated-user-inserts-notification', one(`select 'ROW:' || count(*) from public.notifications where related_job_id = '${R.sched}';`) === '0' ? 'NOT_INSERTED' : 'INSERTED', at(r.status))

    // History
    r = await http(L, 'GET', `/rest/v1/walk_requests?select=id&walker_id=eq.${W1.id}&status=eq.completed`, { token: W1.token })
    record('L30-walker-history', ok(pick(r.json, [R.done, R.assigned]).length === 2), at(r.status))
    r = await http(L, 'GET', `/rest/v1/walk_requests?select=id&client_id=eq.${C.done.id}&status=in.(completed,cancelled)`, { token: C.done.token })
    record('L31-client-history', ok(okRows(r.json, R.done)), at(r.status))

    // Admin dashboards
    r = await http(L, 'GET', '/rest/v1/walk_requests?select=id', { token: ADM.token })
    const visibleNow = ALL.filter((x) => exists(x))
    record('L32-admin-reads-all-bookings', ok(pick(r.json, visibleNow).length === visibleNow.length), at(r.status))
    r = await http(L, 'PATCH', `/rest/v1/walk_requests?id=eq.${R.openPaid}`, { token: ADM.token, body: { status: 'cancelled' }, prefer: 'return=minimal' })
    record('L33-admin-cancels-stuck-booking', ok(field(R.openPaid, 'status') === 'cancelled'), at(r.status))
    r = await http(L, 'POST', '/rest/v1/rpc/find_client_booking_overlaps', { token: ADM.token, body: { p_client_id: C.overlap.id, p_scheduled_for: future, p_window_minutes: 120 } })
    record('L34-admin-overlap-any-client', ok(r.status === 200 && Array.isArray(r.json) && r.json.length === 1), at(r.status))

    // Service role (Edge Functions)
    r = await http(L, 'GET', '/rest/v1/walk_requests?select=id', svcOpts)
    record('L35-service-reads-all-bookings', ok(pick(r.json, visibleNow).length === visibleNow.length), at(r.status))
    r = await http(L, 'PATCH', `/rest/v1/walk_requests?id=eq.${R.openAuth}`, { ...svcOpts, body: { payment_status: 'paid' }, prefer: 'return=minimal' })
    record('L36-service-updates-booking', ok(field(R.openAuth, 'payment_status') === 'paid'), at(r.status))
    r = await http(L, 'POST', '/rest/v1/rpc/find_client_booking_overlaps', { ...svcOpts, body: { p_client_id: C.overlap.id, p_scheduled_for: future, p_window_minutes: 120 } })
    record('L37-service-overlap-any-client', ok(r.status === 200 && Array.isArray(r.json) && r.json.length === 1), at(r.status))
    r = await http(L, 'GET', '/rest/v1/active_dispatch_offers?select=request_id', svcOpts)
    record('L38-service-reads-offers-view', ok(Array.isArray(r.json) && (r.json as Row[]).some((o) => o.request_id === R.offered)), at(r.status))
    // Direct SQL (pg_cron / postgres) overlap call is unrestricted.
    const pgOv = one(`select 'ROW:' || count(*) from public.find_client_booking_overlaps('${C.overlap.id}', '${future}', 120);`)
    record('L39-postgres-overlap-any-client', ok(pgOv === '1'))
  })

  // ------------------------------------------------------------------ compatibility (intended changes)
  await t.test('C compatibility of removed paths (documented behaviour changes)', async () => {
    // Retained offer (useWalkerFlow): once the offer expires the provider no longer sees the
    // booking, so the app drops the retained card instead of showing an unacceptable offer.
    sqlw(`update public.dispatch_attempts set expires_at = now() - interval '1 second' where request_id = '${R.retained}';`)
    let r = await http(L, 'GET', `/rest/v1/walk_requests?select=id,status,walker_id&id=eq.${R.retained}`, { token: W4.token })
    record('C01-retained-offer-after-expiry', okRowsC(r.json, R.retained) ? 'VISIBLE' : 'HIDDEN', `http ${r.status}`)
    // Direct-PATCH release by the assigned walker (useWalkerFlow handleRelease /
    // unassignFutureJob; never called by any UI). Removed by C1b: no longer possible.
    r = await patch(W1, R.autoDispatch, { walker_id: null, selected_walker_id: null, status: 'open', walker_lat: null, walker_lng: null, last_location_update: null, smart_dispatch_state: 'idle' },
      `&walker_id=eq.${W1.id}`)
    record('C02-walker-direct-release', field(R.autoDispatch, 'walker_id') === '<null>' ? 'RELEASED' : 'BLOCKED', `http ${r.status}`)
    // Pre-2026-04-20 app builds accepted by PATCHing an open booking directly. That is the
    // dispatch bypass C1b closes (same as U06/U07); recorded here explicitly.
    r = await patch(W2, R.retained, { status: 'accepted', walker_id: W2.id, walker_lat: null, walker_lng: null, last_location_update: null })
    record('C03-legacy-direct-accept', field(R.retained, 'walker_id') === W2.id ? 'ACCEPTED' : 'BLOCKED', `http ${r.status}`)
  })
  function okRowsC(json: unknown, rid: string) { return pick(json, [rid]).length === 1 }

  await t.test(`recorded outcomes match expected/c1b-${mode}.txt`, () => {
    assert.deepEqual(outcomes, expectedOutcomes(mode))
  })
  await t.test('no outbound integration calls were queued', () => assertIsolation(L))
})

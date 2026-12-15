// Hotfix C1a (anonymous booking access) through the real local Postgres + PostgREST + Auth
// stack, synthetic users and bookings only. Runs only when REGLI_SECURITY_LAB_C1=before|after
// (other runs skip it); the lab must be built from the post-C0 production baseline
// (REGLI_SECURITY_LAB_MODE=after, REGLI_SECURITY_LAB_C0=after).
//   before: the anonymous bypasses reproduce (requires ALLOW_VULN_REPRO=1)
//   after:  anon is denied everywhere; authenticated app flows are unchanged
// Every outcome is derived from database state (row contents before/after, rows returned),
// not from HTTP status alone. The executed case IDs and outcomes must equal
// expected/c1a-<mode>.txt exactly (no case silently added, dropped or changed).
// C1b-scope cases (authenticated cross-tenant access) are recorded unchanged in both modes:
// C1a deliberately does not fix them.

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { LAB_ROOT, assertIsolation, http, lab as getLab, psql, psqlOk, rows, type Lab } from './_guard.ts'

type C1 = 'before' | 'after'
type Row = Record<string, unknown>
const PASSWORD = 'LocalOnly-Test-Pass-123!'
const VIEW = 'provider_dispatchable_walk_requests'

function c1Mode(): C1 | null {
  const m = process.env.REGLI_SECURITY_LAB_C1
  if (m === undefined) return null
  assert.ok(m === 'before' || m === 'after', 'REGLI_SECURITY_LAB_C1 must be "before" or "after"')
  if (m === 'before') assert.equal(process.env.ALLOW_VULN_REPRO, '1', 'C1 before mode reproduces vulnerabilities; set ALLOW_VULN_REPRO=1')
  return m
}

function c1State(lab: Lab): C1 {
  const anonExec = psqlOk(lab, "select has_function_privilege('anon', 'public.find_client_booking_overlaps(uuid,timestamptz,integer)', 'EXECUTE');")
  return anonExec === 't' ? 'before' : 'after'
}

// After Hotfix C1b the C1b-scope cases (B01-B03) are closed and the direct-PATCH release
// (L20, no UI caller) is intentionally removed: expected/c1a-after-c1b.txt.
function c1bApplied(lab: Lab): boolean {
  const n = psqlOk(lab, "select count(*) from pg_policies where schemaname = 'public' and tablename = 'walk_requests' and policyname = 'Walkers can update walk requests';")
  const applied = n === '0'
  const want = process.env.REGLI_SECURITY_LAB_C1B
  if (want !== undefined) assert.equal(applied ? 'after' : 'before', want, `lab database is not in the C1b ${want} state`)
  return applied
}

function expectedFile(mode: C1, c1b: boolean): string {
  return mode === 'after' && c1b ? 'c1a-after-c1b.txt' : `c1a-${mode}.txt`
}

function expectedOutcomes(file: string): Record<string, string> {
  const text = readFileSync(join(LAB_ROOT, 'expected', file), 'utf8')
  const m: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const l = line.trim()
    if (!l || l.startsWith('#')) continue
    const i = l.indexOf(' ')
    m[l.slice(0, i)] = l.slice(i + 1).trim()
  }
  return m
}

test('Hotfix C1a anonymous booking access (database + REST)', async (t) => {
  const mode = c1Mode()
  if (!mode) { t.skip('C1 suite not enabled (set REGLI_SECURITY_LAB_C1=before|after)'); return }
  const lab = await getLab(t)
  if (!lab) return
  const L: Lab = lab
  assert.equal(L.mode, 'after', 'C1 runs on the post-C0 baseline (REGLI_SECURITY_LAB_MODE=after)')
  assert.equal(psqlOk(L, "select has_function_privilege('anon', 'public.accept_dispatch_attempt(uuid,uuid,uuid)', 'EXECUTE');"), 'f', 'C1 runs on the post-C0 state')
  assert.equal(c1State(L), mode, `lab database is not in the C1 ${mode} state`)
  const EXPECTED = expectedFile(mode, c1bApplied(L))

  const RUN = `c1${mode}${Date.now()}`
  const MARK = `c1lab${randomUUID().slice(0, 8)}`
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
  // One client per booking (idx_walk_requests_one_active_per_client).
  const names = ['vRead', 'vViewUpd', 'vViewDel', 'vViewIns', 'vTblUpd', 'vTblDel', 'vTblIns', 'vSched',
    'bClaim', 'bEdit', 'own', 'assigned', 'leave', 'done', 'offered', 'dispatch', 'insertOwn'] as const
  const C = {} as Record<(typeof names)[number], User>
  for (const n of names) C[n] = await user(`c${n}`, 'client')
  const W1 = await user('walker1', 'walker')
  const W2 = await user('walker2', 'walker')
  const W3 = await user('walker3', 'walker')
  const ADM = await user('admin', 'admin')
  const attacker = await user('attacker', 'client')

  const id = () => randomUUID()
  const R = {
    vRead: id(), vViewUpd: id(), vViewDel: id(), vTblUpd: id(), vTblDel: id(), vSched: id(),
    bClaim: id(), bEdit: id(), own: id(), assigned: id(), leave: id(), done: id(), offered: id(), dispatch: id(),
  }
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
  sqlw([
    ins(R.vRead, C.vRead, {}),
    ins(R.vViewUpd, C.vViewUpd, {}),
    ins(R.vViewDel, C.vViewDel, { payment_status: "'unpaid'" }),
    ins(R.vTblUpd, C.vTblUpd, {}),
    ins(R.vTblDel, C.vTblDel, {}),
    ins(R.vSched, C.vSched, sched),
    ins(R.bClaim, C.bClaim, {}),
    ins(R.bEdit, C.bEdit, sched),
    ins(R.own, C.own, { payment_status: "'unpaid'" }),
    ins(R.assigned, C.assigned, { status: "'accepted'", payment_status: "'paid'", walker_id: `'${W1.id}'`, selected_walker_id: `'${W1.id}'` }),
    ins(R.leave, C.leave, { ...sched, status: "'accepted'", walker_id: `'${W1.id}'`, selected_walker_id: `'${W1.id}'` }),
    ins(R.done, C.done, { status: "'completed'", payment_status: "'paid'", walker_id: `'${W1.id}'` }),
    ins(R.offered, C.offered, {}),
    ins(R.dispatch, C.dispatch, {}),
    `insert into public.dispatch_candidates (request_id, walker_id, rank) values ('${R.assigned}', '${W1.id}', 1), ('${R.offered}', '${W2.id}', 1), ('${R.dispatch}', '${W3.id}', 1);`,
    `insert into public.dispatch_attempts (request_id, walker_id, rank, attempt_no, status, expires_at) values
       ('${R.assigned}', '${W1.id}', 1, 1, 'accepted', now() - interval '1 minute'),
       ('${R.offered}', '${W2.id}', 1, 1, 'pending', now() + interval '10 minutes');`,
  ].join('\n'))

  const ALL = Object.values(R)
  const idList = ALL.map((x) => `'${x}'`).join(', ')
  const pick = (json: unknown, ids: string[]) => (Array.isArray(json) ? (json as Row[]).filter((r) => ids.includes(r.id as string)) : [])
  const field = (rid: string, col: string) => one(`select 'ROW:' || coalesce(${col}::text, '<null>') from public.walk_requests where id = '${rid}';`)
  const exists = (rid: string) => one(`select 'ROW:' || count(*) from public.walk_requests where id = '${rid}';`) === '1'
  // Database snapshot: every synthetic booking byte-for-byte, plus the total row count and
  // any row carrying the attack marker.
  const dbSnapshot = () => one(`select 'ROW:' || (select count(*) from public.walk_requests) || ':' ||
      (select count(*) from public.walk_requests where notes like '%${MARK}-attack%' or dog_name like '%${MARK}%') || ':' ||
      coalesce((select md5(string_agg(t::text, '|' order by t.id)) from public.walk_requests t where t.id in (${idList})), '-');`)
  const readOutcome = (status: number, json: unknown, ids: string[]) => {
    const got = pick(json, ids)
    if (got.length > 0) return { o: 'LEAK', d: `http ${status}; rows=${got.length}; secrets=${got.filter((r) => r.stripe_client_secret).length}` }
    return { o: status >= 400 ? 'DENIED' : 'EMPTY', d: `http ${status}` }
  }
  const changed = (before: string, after: string, kind: string) => (before === after ? 'UNCHANGED' : kind)

  const s0 = dbSnapshot()

  // ------------------------------------------------------------------ anonymous attacker
  await t.test('A anonymous access', async () => {
    let r = await http(L, 'GET', `/rest/v1/${VIEW}?select=id,stripe_client_secret,address,notes,user_lat`)
    let x = readOutcome(r.status, r.json, ALL); record('A01-anon-view-select', x.o, x.d)

    let before = field(R.vViewUpd, 'notes')
    r = await http(L, 'PATCH', `/rest/v1/${VIEW}?id=eq.${R.vViewUpd}`, { body: { notes: `${MARK}-attack` }, prefer: 'return=minimal' })
    record('A02-anon-view-update', changed(before, field(R.vViewUpd, 'notes'), 'MODIFIED'), `http ${r.status}`)

    r = await http(L, 'DELETE', `/rest/v1/${VIEW}?id=eq.${R.vViewDel}`, { prefer: 'return=minimal' })
    record('A03-anon-view-delete', exists(R.vViewDel) ? 'UNCHANGED' : 'DELETED', `http ${r.status}`)

    const insId = id()
    r = await http(L, 'POST', `/rest/v1/${VIEW}`, {
      body: { id: insId, client_id: C.vViewIns.id, dog_name: `${MARK}-anon`, status: 'open', booking_timing: 'asap', notes: `${MARK}-attack` }, prefer: 'return=minimal',
    })
    record('A04-anon-view-insert', exists(insId) ? 'INSERTED' : 'NOT_INSERTED', `http ${r.status}`)
    if (exists(insId)) sqlw(`delete from public.walk_requests where id = '${insId}';`)

    r = await http(L, 'GET', '/rest/v1/walk_requests?select=id,stripe_client_secret,address,notes')
    x = readOutcome(r.status, r.json, ALL); record('A05-anon-table-select', x.o, x.d)

    before = field(R.vTblUpd, 'notes')
    r = await http(L, 'PATCH', `/rest/v1/walk_requests?id=eq.${R.vTblUpd}`, { body: { notes: `${MARK}-attack` }, prefer: 'return=minimal' })
    record('A06-anon-table-update', changed(before, field(R.vTblUpd, 'notes'), 'MODIFIED'), `http ${r.status}`)

    r = await http(L, 'DELETE', `/rest/v1/walk_requests?id=eq.${R.vTblDel}`, { prefer: 'return=minimal' })
    record('A07-anon-table-delete', exists(R.vTblDel) ? 'UNCHANGED' : 'DELETED', `http ${r.status}`)

    const insId2 = id()
    r = await http(L, 'POST', '/rest/v1/walk_requests', {
      body: { id: insId2, client_id: C.vViewIns.id, dog_name: `${MARK}-anon`, status: 'open', booking_timing: 'asap', notes: `${MARK}-attack` }, prefer: 'return=minimal',
    })
    record('A08-anon-table-insert', exists(insId2) ? 'INSERTED' : 'NOT_INSERTED', `http ${r.status}`)
    if (exists(insId2)) sqlw(`delete from public.walk_requests where id = '${insId2}';`)

    r = await http(L, 'POST', '/rest/v1/rpc/find_client_booking_overlaps', {
      body: { p_client_id: C.vSched.id, p_scheduled_for: new Date(Date.now() + 2 * 864e5).toISOString(), p_window_minutes: 120 },
    })
    const ovRows = Array.isArray(r.json) ? r.json.length : 0
    record('A09-anon-overlap-rpc', ovRows > 0 ? 'LEAK' : r.status >= 400 ? 'DENIED' : 'EMPTY', `http ${r.status}`)
  })

  // ------------------------------------------------------------------ authenticated through the view
  await t.test('V authenticated access to the unused view', async () => {
    let r = await http(L, 'GET', `/rest/v1/${VIEW}?select=id,stripe_client_secret`, { token: attacker.token })
    const x = readOutcome(r.status, r.json, ALL); record('V01-auth-view-select', x.o, x.d)

    const before = field(R.vViewUpd, 'price')
    r = await http(L, 'PATCH', `/rest/v1/${VIEW}?id=eq.${R.vViewUpd}`, { token: W2.token, body: { price: 1 }, prefer: 'return=minimal' })
    record('V02-walker-view-update', changed(before, field(R.vViewUpd, 'price'), 'MODIFIED'), `http ${r.status}`)

    r = await http(L, 'DELETE', `/rest/v1/${VIEW}?id=eq.${R.vRead}`, { token: attacker.token, prefer: 'return=minimal' })
    record('V03-auth-view-delete', exists(R.vRead) ? 'UNCHANGED' : 'DELETED', `http ${r.status}`)
  })

  // ------------------------------------------------------------------ database-level checks
  await t.test('S database-level privileges (PUBLIC / inherited / defence in depth)', () => {
    const inIds = `id in (${idList})`
    // S01: anon directly in SQL (any grant path, including PUBLIC and inherited roles).
    let r = psql(L, `begin; set local role anon; select set_config('request.jwt.claims', '{"role":"anon"}', true);
select 'ROW:' || count(*) from public.${VIEW} where ${inIds}; rollback;`)
    record('S01-sql-anon-view', r.code !== 0 && /permission denied/.test(r.stderr) ? 'DENIED' : Number(rows(r.stdout).find((l) => l.startsWith('ROW:'))?.slice(4) ?? 0) > 0 ? 'LEAK' : 'EMPTY')

    r = psql(L, `begin; set local role anon; select set_config('request.jwt.claims', '{"role":"anon"}', true);
select 'ROW:' || count(*) from public.walk_requests where ${inIds}; rollback;`)
    record('S02-sql-anon-table', r.code !== 0 ? 'DENIED' : Number(rows(r.stdout).find((l) => l.startsWith('ROW:'))?.slice(4) ?? 0) > 0 ? 'LEAK' : 'EMPTY')

    // S03: even if someone later grants SELECT on the view to PUBLIC, security_invoker makes
    // walk_requests RLS apply, and no policy applies to anon. (Rolled back.)
    r = psql(L, `begin; grant select on public.${VIEW} to public; set local role anon;
select set_config('request.jwt.claims', '{"role":"anon"}', true);
select 'ROW:' || count(*) from public.${VIEW} where ${inIds}; rollback;`, { write: true })
    assert.equal(r.code, 0, r.stderr.slice(0, 300))
    record('S03-sql-public-grant-defence', Number(rows(r.stdout).find((l) => l.startsWith('ROW:'))?.slice(4) ?? 0) > 0 ? 'LEAK' : 'EMPTY')
    assert.equal(psqlOk(L, `select has_table_privilege('public', 'public.${VIEW}', 'SELECT');`), 'f', 'S03 grant was rolled back')

    // S04: every relation anon can SELECT (any schema), scanned for synthetic booking data.
    const pattern = [...ALL, MARK].join('|')
    r = psql(L, `begin; set local role anon; set local statement_timeout = '60s';
select set_config('request.jwt.claims', '{"role":"anon"}', true);
do $$ declare rel record; n bigint; leaks text := ''; begin
  for rel in select c.oid::regclass as r from pg_class c join pg_namespace ns on ns.oid = c.relnamespace
             where c.relkind in ('r', 'v', 'm', 'p', 'f') and ns.nspname not in ('pg_catalog', 'information_schema')
               and ns.nspname !~ '^pg_' and has_table_privilege(c.oid, 'SELECT') order by 1 loop
    begin
      execute format('select count(*) from %s t where t::text ~ %L', rel.r, '${pattern}') into n;
      if n > 0 then leaks := leaks || rel.r::text || ','; end if;
    exception when others then null;
    end;
  end loop;
  raise notice 'LEAKS:%', coalesce(nullif(rtrim(leaks, ','), ''), 'NONE');
end $$;
rollback;`)
    assert.equal(r.code, 0, r.stderr.slice(0, 300))
    const leaks = r.stderr.match(/LEAKS:(\S+)/)?.[1] ?? 'MISSING'
    record('S04-anon-all-readable-relations', leaks === 'NONE' ? 'NONE' : `LEAK:${leaks}`)

    // S05: anon-executable SECURITY DEFINER functions (non-trigger) whose body references
    // walk_requests: remaining anonymous RPC surface over bookings.
    const fns = psqlOk(L, `select coalesce(string_agg(p.proname, ',' order by p.proname), 'NONE') from pg_proc p
      where p.pronamespace = 'public'::regnamespace and p.prosecdef and p.prorettype <> 'trigger'::regtype
        and p.prosrc ilike '%walk_requests%' and has_function_privilege('anon', p.oid, 'EXECUTE');`)
    record('S05-anon-definer-fns-over-walk_requests', fns)

    // S06: no unauthorized database change from the attacker phases (A, V).
    record('S06-attacker-phases-db-diff', s0 === dbSnapshot() ? 'UNCHANGED' : 'CHANGED')
  })

  // ------------------------------------------------------------------ C1b scope (unchanged by C1a)
  await t.test('B authenticated cross-tenant access (C1b scope, unchanged by C1a)', async () => {
    let r = await http(L, 'PATCH', `/rest/v1/walk_requests?id=eq.${R.bClaim}`, { token: attacker.token, body: { walker_id: attacker.id, status: 'accepted' }, prefer: 'return=minimal' })
    record('B01-auth-claims-open-paid-booking', field(R.bClaim, 'walker_id') === attacker.id ? 'MODIFIED' : 'UNCHANGED', `http ${r.status}`)

    const before = field(R.bEdit, 'price')
    r = await http(L, 'PATCH', `/rest/v1/walk_requests?id=eq.${R.bEdit}`, { token: W2.token, body: { price: 1 }, prefer: 'return=minimal' })
    record('B02-walker-edits-unrelated-booking', changed(before, field(R.bEdit, 'price'), 'MODIFIED'), `http ${r.status}`)

    r = await http(L, 'GET', '/rest/v1/walk_requests?select=id,stripe_client_secret', { token: W2.token })
    const x = readOutcome(r.status, r.json, [R.vTblUpd, R.vSched, R.own]); record('B03-walker-reads-unrelated-bookings', x.o, x.d)

    r = await http(L, 'PATCH', `/rest/v1/profiles?id=eq.${attacker.id}`, { token: attacker.token, body: { role: 'walker' }, prefer: 'return=minimal' })
    record('B04-user-switches-own-role', one(`select 'ROW:' || role from public.profiles where id = '${attacker.id}';`) === 'walker' ? 'SWITCHED' : 'UNCHANGED', `http ${r.status}`)
    sqlw(`update public.profiles set role = 'client' where id = '${attacker.id}';`)
  })

  // ------------------------------------------------------------------ legitimate flows
  await t.test('L legitimate app flows', async () => {
    const okRows = (json: unknown, rid: string) => pick(json, [rid]).length === 1
    const ok = (b: boolean) => (b ? 'OK' : 'FAIL')
    const at = (status: number) => `http ${status}`

    // Client
    let r = await http(L, 'GET', `/rest/v1/walk_requests?select=id,status,stripe_client_secret&id=eq.${R.own}`, { token: C.own.token })
    record('L01-client-reads-own-booking', ok(okRows(r.json, R.own)), at(r.status))

    const newId = id()
    r = await http(L, 'POST', '/rest/v1/walk_requests', {
      token: C.insertOwn.token, body: { id: newId, client_id: C.insertOwn.id, dog_name: 'LabDog', status: 'open', booking_timing: 'asap', price: 50 }, prefer: 'return=minimal',
    })
    record('L02-client-creates-own-booking', ok(exists(newId)), at(r.status))

    r = await http(L, 'POST', '/rest/v1/rpc/find_client_booking_overlaps', {
      token: C.vSched.token, body: { p_client_id: C.vSched.id, p_scheduled_for: new Date(Date.now() + 2 * 864e5).toISOString(), p_window_minutes: 120 },
    })
    record('L03-client-overlap-check-own', ok(r.status === 200 && Array.isArray(r.json) && r.json.length === 1), at(r.status))

    // Walker: offer visibility
    r = await http(L, 'GET', `/rest/v1/walk_requests?select=id&id=eq.${R.offered}`, { token: W2.token })
    record('L04-offered-walker-reads-offer', ok(okRows(r.json, R.offered)), at(r.status))
    r = await http(L, 'GET', `/rest/v1/active_dispatch_offers?select=request_id&walker_id=eq.${W2.id}`, { token: W2.token })
    record('L05-offered-walker-active-offers-view', ok(Array.isArray(r.json) && (r.json as Row[]).some((o) => o.request_id === R.offered)), at(r.status))

    // ASAP dispatch through the service-role RPCs (start-dispatch / advance-dispatch /
    // accept-dispatch), then the accepted walker sees the booking.
    r = await http(L, 'POST', '/rest/v1/rpc/advance_dispatch_request', { ...svcOpts, body: { p_request_id: R.dispatch, p_timeout_seconds: 20 } })
    const att = one(`select 'ROW:' || id from public.dispatch_attempts where request_id = '${R.dispatch}' and status = 'pending' and walker_id = '${W3.id}';`)
    record('L06-service-dispatch-creates-attempt', ok(r.status === 200 && att !== 'NONE'), at(r.status))
    r = await http(L, 'POST', '/rest/v1/rpc/accept_dispatch_attempt', { ...svcOpts, body: { p_request_id: R.dispatch, p_attempt_id: att, p_walker_id: W3.id } })
    record('L07-service-accept-assigns-walker', ok(r.status === 200 && field(R.dispatch, 'walker_id') === W3.id && field(R.dispatch, 'status') === 'accepted'), at(r.status))
    r = await http(L, 'GET', `/rest/v1/walk_requests?select=id&walker_id=eq.${W3.id}`, { token: W3.token })
    record('L08-assigned-walker-reads-new-job', ok(okRows(r.json, R.dispatch)), at(r.status))

    // Walker: assigned job lifecycle (tracking, arrive, client confirms, start, issue, complete)
    r = await http(L, 'GET', `/rest/v1/walk_requests?select=id&walker_id=eq.${W1.id}`, { token: W1.token })
    record('L09-assigned-walker-reads-job', ok(okRows(r.json, R.assigned)), at(r.status))
    const ts = new Date().toISOString()
    r = await http(L, 'PATCH', `/rest/v1/walk_requests?id=eq.${R.assigned}&walker_id=eq.${W1.id}`, {
      token: W1.token, body: { walker_lat: 32.1, walker_lng: 34.8, last_location_update: ts }, prefer: 'return=minimal',
    })
    record('L10-walker-tracking-update', ok(field(R.assigned, 'walker_lat') === '32.1'), at(r.status))
    r = await http(L, 'GET', `/rest/v1/walk_requests?select=id,walker_lat&id=eq.${R.assigned}`, { token: C.assigned.token })
    record('L11-client-sees-tracking', ok(pick(r.json, [R.assigned])[0]?.walker_lat === 32.1), at(r.status))
    r = await http(L, 'PATCH', `/rest/v1/walk_requests?id=eq.${R.assigned}&walker_id=eq.${W1.id}&status=eq.accepted`, {
      token: W1.token, body: { provider_arrived_at: ts }, prefer: 'return=minimal',
    })
    record('L12-walker-arrives', ok(field(R.assigned, 'provider_arrived_at') !== '<null>'), at(r.status))
    r = await http(L, 'PATCH', `/rest/v1/walk_requests?id=eq.${R.assigned}&client_id=eq.${C.assigned.id}&status=eq.accepted&provider_arrived_at=not.is.null&client_arrival_confirmed_at=is.null`, {
      token: C.assigned.token, body: { client_arrival_confirmed_at: ts }, prefer: 'return=representation',
    })
    record('L13-client-confirms-arrival', ok(field(R.assigned, 'client_arrival_confirmed_at') !== '<null>'), at(r.status))
    r = await http(L, 'PATCH', `/rest/v1/walk_requests?id=eq.${R.assigned}&walker_id=eq.${W1.id}`, {
      token: W1.token, body: { service_started_at: ts }, prefer: 'return=minimal',
    })
    record('L14-walker-starts-service', ok(field(R.assigned, 'service_started_at') !== '<null>'), at(r.status))
    r = await http(L, 'PATCH', `/rest/v1/walk_requests?id=eq.${R.assigned}&walker_id=eq.${W1.id}`, {
      token: W1.token, body: { notes: `${MARK} gate code [SYSTEM:PROVIDER_ISSUE]` }, prefer: 'return=minimal',
    })
    record('L15-walker-reports-issue', ok(field(R.assigned, 'notes').endsWith('[SYSTEM:PROVIDER_ISSUE]')), at(r.status))
    r = await http(L, 'PATCH', `/rest/v1/walk_requests?id=eq.${R.assigned}&walker_id=eq.${W1.id}&status=eq.accepted&service_started_at=not.is.null`, {
      token: W1.token, body: { service_completed_at: ts }, prefer: 'return=minimal',
    })
    record('L16-walker-completes-service', ok(field(R.assigned, 'service_completed_at') !== '<null>'), at(r.status))
    // Completion is finalised server-side (capture-payment, service_role).
    r = await http(L, 'PATCH', `/rest/v1/walk_requests?id=eq.${R.assigned}`, { ...svcOpts, body: { status: 'completed' }, prefer: 'return=minimal' })
    record('L17-service-marks-completed', ok(field(R.assigned, 'status') === 'completed'), at(r.status))

    // History
    r = await http(L, 'GET', `/rest/v1/walk_requests?select=id&walker_id=eq.${W1.id}&status=eq.completed`, { token: W1.token })
    record('L18-walker-history', ok(pick(r.json, [R.done, R.assigned]).length === 2), at(r.status))
    r = await http(L, 'GET', `/rest/v1/walk_requests?select=id&client_id=eq.${C.done.id}`, { token: C.done.token })
    record('L19-client-history', ok(okRows(r.json, R.done)), at(r.status))

    // Walker leaves a future scheduled job (useWalkerFlow handleRelease filters).
    r = await http(L, 'PATCH', `/rest/v1/walk_requests?id=eq.${R.leave}&walker_id=eq.${W1.id}&dispatch_state=neq.dispatched`, {
      token: W1.token, body: { walker_id: null, selected_walker_id: null, status: 'open', walker_lat: null, walker_lng: null, last_location_update: null, smart_dispatch_state: 'idle' },
      prefer: 'return=minimal',
    })
    record('L20-walker-leaves-scheduled-job', ok(field(R.leave, 'walker_id') === '<null>' && field(R.leave, 'status') === 'open'), at(r.status))

    // Client cancels own open booking (useClientFlow cancel).
    r = await http(L, 'PATCH', `/rest/v1/walk_requests?id=eq.${R.own}&client_id=eq.${C.own.id}`, {
      token: C.own.token, body: { status: 'cancelled', smart_dispatch_state: 'cancelled', dispatch_state: 'cancelled' }, prefer: 'return=representation',
    })
    record('L21-client-cancels-own-booking', ok(field(R.own, 'status') === 'cancelled'), at(r.status))

    // Admin dashboards
    r = await http(L, 'GET', '/rest/v1/walk_requests?select=id', { token: ADM.token })
    const visibleNow = ALL.filter((x) => exists(x))
    record('L22-admin-reads-all-bookings', ok(pick(r.json, visibleNow).length === visibleNow.length), at(r.status))
    r = await http(L, 'PATCH', `/rest/v1/walk_requests?id=eq.${R.vSched}`, { token: ADM.token, body: { status: 'cancelled' }, prefer: 'return=minimal' })
    record('L23-admin-cancels-stuck-booking', ok(field(R.vSched, 'status') === 'cancelled'), at(r.status))

    // Service role (Edge Functions)
    r = await http(L, 'GET', '/rest/v1/walk_requests?select=id', svcOpts)
    record('L24-service-reads-all-bookings', ok(pick(r.json, visibleNow).length === visibleNow.length), at(r.status))
    r = await http(L, 'GET', `/rest/v1/${VIEW}?select=id`, svcOpts)
    record('L25-service-reads-view', ok(pick(r.json, [R.vTblUpd, R.offered]).length === 2), at(r.status))
    r = await http(L, 'PATCH', `/rest/v1/walk_requests?id=eq.${R.vTblUpd}`, { ...svcOpts, body: { payment_status: 'paid' }, prefer: 'return=minimal' })
    record('L26-service-updates-booking', ok(field(R.vTblUpd, 'payment_status') === 'paid'), at(r.status))
  })

  await t.test(`recorded outcomes match expected/${EXPECTED}`, () => {
    assert.deepEqual(outcomes, expectedOutcomes(EXPECTED))
  })
  await t.test('no outbound integration calls were queued', () => assertIsolation(L))
})

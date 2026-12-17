// Hotfix C0 (database half) through the real local Postgres + PostgREST + Auth stack.
// Runs only when REGLI_SECURITY_LAB_C0=before|after is set (the Hotfix A run skips it);
// the lab must be built from the post-Hotfix-A baseline (REGLI_SECURITY_LAB_MODE=after).
//   before: the dispatch RPC / view bypasses reproduce (requires ALLOW_VULN_REPRO=1)
//   after:  API roles are denied, legitimate service-role / cron flows keep working
// Every outcome is verified from database state, not from HTTP status alone.

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { LAB_ROOT, http, lab as getLab, psql, psqlOk, rows, type Lab } from './_guard.ts'

type C0 = 'before' | 'after'
const PASSWORD = 'LocalOnly-Test-Pass-123!'
const RPCS: Array<[string, string]> = [
  ['accept_dispatch_attempt', "'00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000002'::uuid, '00000000-0000-4000-8000-000000000003'::uuid"],
  ['decline_dispatch_attempt', "'00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000002'::uuid, '00000000-0000-4000-8000-000000000003'::uuid, 20"],
  ['advance_dispatch_request', "'00000000-0000-4000-8000-000000000001'::uuid, 20"],
  ['process_expired_dispatch_attempts', '1, 20'],
  ['log_dispatch_event', "'00000000-0000-4000-8000-000000000001'::uuid, null::uuid, 'lab'::text, '{}'::jsonb"],
]

function c0Mode(): C0 | null {
  const m = process.env.REGLI_SECURITY_LAB_C0
  if (m === undefined) return null
  assert.ok(m === 'before' || m === 'after', 'REGLI_SECURITY_LAB_C0 must be "before" or "after"')
  if (m === 'before') assert.equal(process.env.ALLOW_VULN_REPRO, '1', 'C0 before mode reproduces vulnerabilities; set ALLOW_VULN_REPRO=1')
  return m
}

function c0State(lab: Lab): C0 {
  const anonExec = psqlOk(lab, "select has_function_privilege('anon', 'public.accept_dispatch_attempt(uuid,uuid,uuid)', 'EXECUTE');")
  return anonExec === 't' ? 'before' : 'after'
}

type User = { id: string; token: string }

test('Hotfix C0 dispatch authorization (database)', async (t) => {
  const mode = c0Mode()
  if (!mode) { t.skip('C0 suite not enabled (set REGLI_SECURITY_LAB_C0=before|after)'); return }
  const lab = await getLab(t)
  if (!lab) return
  const L: Lab = lab
  assert.equal(L.mode, 'after', 'C0 runs on the post-Hotfix-A baseline (REGLI_SECURITY_LAB_MODE=after)')
  assert.equal(c0State(L), mode, `lab database is not in the C0 ${mode} state`)
  const RUN = `c0${mode}${Date.now()}`
  const vuln = (before: boolean) => (mode === 'before' ? before : !before)

  async function signup(tag: string, role: 'client' | 'walker'): Promise<User> {
    const r = await http(L, 'POST', '/auth/v1/signup', { body: { email: `${tag}.${RUN}@lab.invalid`, password: PASSWORD } })
    assert.equal(r.status, 200, `signup ${tag}: ${r.status}`)
    const j = r.json as { access_token: string; user: { id: string } }
    psqlOk(L, `insert into public.profiles (id, email, role, full_name) values ('${j.user.id}', '${tag}.${RUN}@lab.invalid', '${role}', 'Lab ${tag}')
      on conflict (id) do update set role = excluded.role;`, { write: true })
    return { id: j.user.id, token: j.access_token }
  }

  // One open, paid ASAP request with candidates W1 (rank 1, pending offer) and W2 (rank 2).
  async function offer(opts: { expired?: boolean } = {}) {
    const client = await signup(`client${randomUUID().slice(0, 6)}`, 'client')
    const w1 = await signup(`w1${randomUUID().slice(0, 6)}`, 'walker')
    const w2 = await signup(`w2${randomUUID().slice(0, 6)}`, 'walker')
    const req = randomUUID()
    const att = randomUUID()
    psqlOk(L, `
insert into public.walk_requests (id, client_id, status, payment_status, stripe_payment_intent_id, booking_timing, price, service_type, dog_name, address)
  values ('${req}', '${client.id}', 'open', 'authorized', 'pi_lab_${req.slice(0, 8)}', 'asap', 40, 'quick', 'Lab Dog', 'Lab Street 1');
insert into public.dispatch_candidates (request_id, walker_id, rank, score) values ('${req}', '${w1.id}', 1, 0.9), ('${req}', '${w2.id}', 2, 0.8);
insert into public.dispatch_attempts (id, request_id, walker_id, rank, attempt_no, status, expires_at)
  values ('${att}', '${req}', '${w1.id}', 1, 1, 'pending', now() + interval '${opts.expired ? '-1' : '10'} minutes');
update public.walk_requests set dispatch_state = 'dispatched', smart_dispatch_state = 'dispatching', smart_dispatch_cursor = 1,
  smart_dispatch_expires_at = now() + interval '10 minutes' where id = '${req}';
`, { write: true })
    return { client, w1, w2, req, att }
  }

  const requestState = (req: string) => psqlOk(L, `select coalesce(walker_id::text, '-') || ' ' || status || ' ' || smart_dispatch_state from public.walk_requests where id = '${req}';`)
  const attempts = (req: string) => rows(psqlOk(L, `select attempt_no || ':' || status from public.dispatch_attempts where request_id = '${req}' order by attempt_no;`))
  const events = (req: string) => Number(psqlOk(L, `select count(*) from public.dispatch_events where request_id = '${req}';`))
  const errCode = (j: unknown) => (j && typeof j === 'object' && !Array.isArray(j) ? (j as { code?: string }).code ?? null : null)

  // ---------- SQL-level effective privileges (role switch, rolled back) ----------
  for (const [fn, args] of RPCS) {
    for (const role of ['anon', 'authenticated', 'service_role'] as const) {
      await t.test(`SQL ${role} -> ${fn}`, () => {
        // Synthetic ids: the body may fail on data (e.g. a foreign key) once execution is
        // permitted. The privilege outcome is therefore "permission denied" vs "body ran".
        const r = psql(L, `begin; set local role ${role}; select * from public.${fn}(${args}); rollback;`, { write: true })
        const denied = new RegExp(`permission denied for function ${fn}`).test(r.stderr)
        const allowed = !denied && (r.code === 0 || /violates foreign key constraint/.test(r.stderr))
        assert.ok(denied || allowed, `${role} ${fn}: unexpected error ${r.stderr.match(/ERROR:.*/)?.[0]}`)
        const expected = role === 'service_role' ? true : vuln(true)
        assert.equal(allowed, expected, `${role} ${fn}: ${r.stderr.match(/ERROR:.*/)?.[0] ?? 'allowed'}`)
      })
    }
  }

  await t.test('cron job 33 command runs as postgres (owner) in both states', () => {
    const r = psql(L, 'begin; select count(*) from public.process_expired_dispatch_attempts(100, 20); rollback;', { write: true })
    assert.equal(r.code, 0, r.stderr)
  })

  // ---------- active_dispatch_offers through PostgREST ----------
  await t.test('anon cannot read active_dispatch_offers', async () => {
    const o = await offer()
    const r = await http(L, 'GET', `/rest/v1/active_dispatch_offers?request_id=eq.${o.req}&select=id,client_email,client_full_name`)
    const leaked = r.status === 200 && Array.isArray(r.json) && r.json.length > 0
    assert.equal(leaked, vuln(true), `http=${r.status} code=${errCode(r.json)}`)
    if (mode === 'after') assert.equal(errCode(r.json), '42501')
  })

  await t.test("another walker cannot see a walker's offer (or the client's PII)", async () => {
    const o = await offer()
    const r = await http(L, 'GET', `/rest/v1/active_dispatch_offers?request_id=eq.${o.req}&select=*`, { token: o.w2.token })
    assert.equal(r.status, 200)
    const seen = (r.json as unknown[]).length
    assert.equal(seen > 0, vuln(true), `rows=${seen}`)
  })

  await t.test('the client of the request cannot read offers through the view', async () => {
    const o = await offer()
    const r = await http(L, 'GET', `/rest/v1/active_dispatch_offers?request_id=eq.${o.req}&select=id`, { token: o.client.token })
    assert.equal((r.json as unknown[]).length > 0, vuln(true))
  })

  await t.test('walker app query (select=* filtered by own walker_id) still returns the own offer', async () => {
    const o = await offer()
    const now = new Date().toISOString()
    const r = await http(L, 'GET', `/rest/v1/active_dispatch_offers?select=*&walker_id=eq.${o.w1.id}&status=eq.pending&expires_at=gt.${now}&order=expires_at.asc`, { token: o.w1.token })
    assert.equal(r.status, 200)
    const list = r.json as Array<Record<string, unknown>>
    assert.equal(list.length, 1)
    assert.equal(list[0].request_id, o.req)
    assert.equal(list[0].id, o.att)
    const narrow = await http(L, 'GET', `/rest/v1/active_dispatch_offers?select=id,request_id,walker_id,rank,score,offered_at,expires_at,attempt_no,request_status,dispatch_state&walker_id=eq.${o.w1.id}&order=expires_at.asc`, { token: o.w1.token })
    assert.equal((narrow.json as unknown[]).length, 1, 'useWalkerDispatch query')
  })

  await t.test('service_role still sees every active offer', async () => {
    const o = await offer()
    const r = await http(L, 'GET', `/rest/v1/active_dispatch_offers?request_id=eq.${o.req}&select=id`, { token: L.service, apikey: L.service })
    assert.equal((r.json as unknown[]).length, 1)
  })

  await t.test('API roles cannot write through the view', async () => {
    const o = await offer()
    for (const token of [undefined, o.w1.token]) {
      const r = await http(L, 'PATCH', `/rest/v1/active_dispatch_offers?request_id=eq.${o.req}`, { token, body: { status: 'accepted' } })
      assert.ok(r.status >= 400, `write allowed http=${r.status}`)
    }
    assert.deepEqual(attempts(o.req), ['1:pending'])
  })

  // ---------- RPC hijack through PostgREST ----------
  await t.test('another walker cannot accept an offer as its walker via RPC', async () => {
    const o = await offer()
    const r = await http(L, 'POST', '/rest/v1/rpc/accept_dispatch_attempt', {
      token: o.w2.token, body: { p_request_id: o.req, p_attempt_id: o.att, p_walker_id: o.w1.id },
    })
    const hijacked = requestState(o.req).startsWith(o.w1.id)
    assert.equal(hijacked, vuln(true), `http=${r.status} state=${requestState(o.req)}`)
    if (mode === 'after') assert.equal(errCode(r.json), '42501')
  })

  for (const [fn, body] of [
    ['advance_dispatch_request', (o: { req: string }) => ({ p_request_id: o.req, p_timeout_seconds: 20 })],
    ['decline_dispatch_attempt', (o: { req: string; att: string; w1: User }) => ({ p_request_id: o.req, p_attempt_id: o.att, p_walker_id: o.w1.id })],
    ['log_dispatch_event', (o: { req: string }) => ({ p_request_id: o.req, p_event_type: 'lab_injected' })],
    ['process_expired_dispatch_attempts', () => ({ p_limit: 100, p_timeout_seconds: 20 })],
  ] as const) {
    await t.test(`anon cannot execute ${fn} via RPC`, async () => {
      const o = await offer({ expired: fn === 'process_expired_dispatch_attempts' || fn === 'advance_dispatch_request' })
      const beforeAttempts = attempts(o.req).join(',')
      const beforeEvents = events(o.req)
      const r = await http(L, 'POST', `/rest/v1/rpc/${fn}`, { body: (body as (x: typeof o) => unknown)(o) })
      const changed = attempts(o.req).join(',') !== beforeAttempts || events(o.req) !== beforeEvents
      assert.equal(changed, vuln(true), `http=${r.status} code=${errCode(r.json)}`)
      if (mode === 'after') assert.equal(errCode(r.json), '42501')
    })
  }

  // ---------- Legitimate flows (both states) ----------
  await t.test('accept-dispatch flow: service_role accept for the offered walker', async () => {
    const o = await offer()
    const r = await http(L, 'POST', '/rest/v1/rpc/accept_dispatch_attempt', {
      token: L.service, apikey: L.service, body: { p_request_id: o.req, p_attempt_id: o.att, p_walker_id: o.w1.id },
    })
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.equal((r.json as Array<{ ok: boolean }>)[0].ok, true, JSON.stringify(r.json))
    assert.match(requestState(o.req), new RegExp(`^${o.w1.id} accepted `))
  })

  await t.test('decline-dispatch flow: service_role decline advances to the next candidate', async () => {
    const o = await offer()
    const r = await http(L, 'POST', '/rest/v1/rpc/decline_dispatch_attempt', {
      token: L.service, apikey: L.service, body: { p_request_id: o.req, p_attempt_id: o.att, p_walker_id: o.w1.id, p_timeout_seconds: 20 },
    })
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.deepEqual(attempts(o.req), ['1:rejected', '2:pending'])
    assert.ok(events(o.req) > 0, 'decline logged through log_dispatch_event')
  })

  await t.test('background recovery: cron 33 command advances an expired offer', async () => {
    const o = await offer({ expired: true })
    psqlOk(L, 'select count(*) from public.process_expired_dispatch_attempts(100, 20);', { write: true })
    assert.deepEqual(attempts(o.req), ['1:expired', '2:pending'])
  })

  await t.test('advance-dispatch flow: service_role advance_dispatch_request', async () => {
    const o = await offer({ expired: true })
    const r = await http(L, 'POST', '/rest/v1/rpc/advance_dispatch_request', { token: L.service, apikey: L.service, body: { p_request_id: o.req, p_timeout_seconds: 20 } })
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.deepEqual(attempts(o.req), ['1:expired', '2:pending'])
  })

  await t.test('start-dispatch / run-scheduled-dispatch logging: service_role log_dispatch_event', async () => {
    const o = await offer()
    const n = events(o.req)
    const r = await http(L, 'POST', '/rest/v1/rpc/log_dispatch_event', { token: L.service, apikey: L.service, body: { p_request_id: o.req, p_event_type: 'lab_service' } })
    assert.ok(r.status === 200 || r.status === 204, `http=${r.status}`)
    assert.equal(events(o.req), n + 1)
  })

  // ---------- The lab reproduces the production state the deployment gate checks ----------
  // before: equals expected/c0-predeploy.txt (captured read-only from production)
  // after:  equals expected/c0-postdeploy.txt (what deploy-c0-db.sh requires after the push)
  // The lab runs no cron (isolation), so cron clauses/rows are excluded here; the gate checks them.
  await t.test(`C0 state equals expected/c0-${mode === 'before' ? 'pre' : 'post'}deploy.txt (cron rows excluded)`, () => {
    const sql = readFileSync(join(LAB_ROOT, 'sql', 'c0-predeploy.sql'), 'utf8').replace(/\n {2}-- cron:[\s\S]*?(?=\n {2}-- Hotfix A)/, '')
    assert.ok(!/cron\.job/.test(sql), 'cron clauses not removed')
    const lab = rows(psqlOk(L, sql))
    // After the dispatch timeout reliability migration (2026121701) the three replaced dispatch
    // functions differ by exactly the reviewed bodies: expected/c0-postdeploy-after-dtr.txt.
    const dtr = mode === 'after' && psqlOk(L, "select count(*) from supabase_migrations.schema_migrations where version = '2026121701';") === '1'
    const file = join(LAB_ROOT, 'expected', `c0-${mode === 'before' ? 'pre' : 'post'}deploy${dtr ? '-after-dtr' : ''}.txt`)
    const expected = readFileSync(file, 'utf8').split('\n').filter((l) => l && !l.startsWith('cron '))
    assert.deepEqual(lab, expected)
  })

  // ---------- Post-migration structure ----------
  if (mode === 'after') {
    await t.test('functions keep SECURITY DEFINER with pinned search_path', () => {
      const out = rows(psqlOk(L, `select proname || ' ' || prosecdef || ' ' || coalesce(array_to_string(proconfig, ';'), '-') from pg_proc
        where pronamespace = 'public'::regnamespace and proname in ('accept_dispatch_attempt','decline_dispatch_attempt','advance_dispatch_request','process_expired_dispatch_attempts','log_dispatch_event') order by 1;`))
      assert.equal(out.length, 5)
      for (const line of out) assert.match(line, / true search_path=public, pg_temp$/)
    })
    await t.test('view is a security barrier with the own-offer row filter and SELECT-only grants', () => {
      const def = psqlOk(L, "select pg_get_viewdef('public.active_dispatch_offers'::regclass, true);")
      assert.ok(def.includes("AND (dc.walker_id = auth.uid() OR (CURRENT_USER <> ALL (ARRAY['anon'::name, 'authenticated'::name])))"), def.slice(-200))
      assert.equal(psqlOk(L, "select 'security_barrier=true' = any(reloptions) from pg_class where oid = 'public.active_dispatch_offers'::regclass;"), 't')
      const acl = psqlOk(L, "select relacl::text from pg_class where oid = 'public.active_dispatch_offers'::regclass;")
      assert.equal(acl, '{postgres=arwdDxtm/postgres,authenticated=r/postgres,service_role=r/postgres}')
    })
  }
})

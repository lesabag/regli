// Hotfix C1a migration atomicity, drift gates and bounded locking (sabotage; requires
// ALLOW_LAB_SABOTAGE=1). Uses the exact migration file from supabase/migrations, executed as
// one transaction the way the migration runner executes it. Every sabotage must leave the
// security fingerprint AND the C1a state (sql/c1a-state.sql: view options incl.
// security_invoker, ACLs, effective privileges, policies, function ACL) byte-identical.
//   before state (REGLI_SECURITY_LAB_C1=before):
//     X1 failure after the last statement          -> full rollback
//     X2 drift: view definition                    -> precondition aborts, nothing applied
//     X3 drift: view ACL (extra PUBLIC grant)      -> precondition aborts
//     X4 drift: view already security_invoker      -> precondition aborts
//     X5 drift: a walk_requests policy expression  -> precondition aborts
//     X6 drift: extra walk_requests policy         -> precondition aborts
//     X7 drift: overlap function body              -> precondition aborts
//     X8 drift: overlap function ACL               -> precondition aborts
//     X9 a session holds a lock on walk_requests   -> aborts with lock timeout within the 5s bound
//     X10 a session holds a lock on the view        -> aborts with lock timeout within the 5s bound
//   after state (REGLI_SECURITY_LAB_C1=after):
//     X11 re-running the applied migration aborts at the preconditions, nothing changes

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import test from 'node:test'
import { DB_CONTAINER, REPO_ROOT, fingerprint, identityPrelude, lab as getLab, psql, psqlOk, readSql, type Lab } from './_guard.ts'

const MIGRATION = '2026121301_security_c1a_anonymous_booking_access.sql'
const VIEW = 'public.provider_dispatchable_walk_requests'

test('Hotfix C1a migration atomicity and drift gates', async (t) => {
  const mode = process.env.REGLI_SECURITY_LAB_C1
  if (mode !== 'before' && mode !== 'after') { t.skip('C1 suite not enabled (set REGLI_SECURITY_LAB_C1=before|after)'); return }
  if (process.env.ALLOW_LAB_SABOTAGE !== '1') { t.skip('sabotage tests not enabled (set ALLOW_LAB_SABOTAGE=1)'); return }
  const lab = await getLab(t)
  if (!lab) return
  const L: Lab = lab
  const anonExec = psqlOk(L, "select has_function_privilege('anon', 'public.find_client_booking_overlaps(uuid,timestamptz,integer)', 'EXECUTE');")
  assert.equal(anonExec === 't' ? 'before' : 'after', mode, `lab database is not in the C1 ${mode} state`)

  const sql = readFileSync(join(REPO_ROOT, 'supabase', 'migrations', MIGRATION), 'utf8')
  const snapshot = () => [fingerprint(L).join('\n'), psqlOk(L, readSql('c1a-state.sql'))].join('\n#\n')
  const base = snapshot()
  const unchanged = () => {
    assert.equal(snapshot(), base, 'database security state changed')
    assert.equal(psqlOk(L, "select current_setting('lock_timeout') || '/' || current_setting('statement_timeout');"), '0/0', 'SET LOCAL leaked')
  }
  // Runs `<drift>` and then the exact migration file in ONE transaction; the drift is rolled
  // back together with everything else.
  const withDrift = (drift: string) => psql(L, `begin;\n${drift}\n${sql}\ncommit;\n`, { write: true })

  if (mode === 'after') {
    await t.test('X11 re-running the applied migration aborts at the preconditions, nothing changes', () => {
      const r = psql(L, `begin;\n${sql}\ncommit;\n`, { write: true })
      assert.notEqual(r.code, 0)
      assert.match(r.stderr, /C1a precondition: provider_dispatchable_walk_requests has options \{security_invoker=true\}/)
      unchanged()
    })
    return
  }

  await t.test('X1 failure after the last statement rolls back the whole file', () => {
    const r = psql(L, `begin;\n${sql}\ndo $x$ begin raise exception 'c1a sabotage X1'; end $x$;\ncommit;\n`, { write: true })
    assert.notEqual(r.code, 0)
    assert.match(r.stderr, /c1a sabotage X1/)
    // The migration itself completed (its postconditions passed) before the injected failure.
    assert.doesNotMatch(r.stderr, /C1a (pre|post)condition/)
    unchanged()
  })

  const drifts: Array<[string, string, RegExp]> = [
    ['X2 drift: view definition', `do $x$ begin execute 'create or replace view ${VIEW} as '
      || btrim(pg_get_viewdef('${VIEW}'::regclass, true), E' \\n\\t;') || ' AND true'; end $x$;`,
    /C1a precondition: unexpected provider_dispatchable_walk_requests definition/],
    ['X3 drift: view ACL (extra PUBLIC grant)', `grant select on ${VIEW} to public;`,
      /C1a precondition: unexpected provider_dispatchable_walk_requests ACL/],
    ['X4 drift: view already security_invoker', `alter view ${VIEW} set (security_invoker = true);`,
      /C1a precondition: provider_dispatchable_walk_requests has options/],
    ['X5 drift: a walk_requests policy expression', `alter policy wr_walker_select on public.walk_requests using (true);`,
      /C1a precondition: walk_requests policies differ from the reviewed state: missing wr_walker_select; unexpected wr_walker_select/],
    ['X6 drift: extra walk_requests policy', `create policy lab_c1_extra on public.walk_requests for select to anon using (true);`,
      /C1a precondition: walk_requests policies differ from the reviewed state: unexpected lab_c1_extra/],
    ['X7 drift: overlap function body', `do $x$ declare d text := pg_get_functiondef('public.find_client_booking_overlaps(uuid,timestamptz,integer)'::regprocedure);
      begin execute replace(d, '$function$', E'$function$\\n') ; end $x$;`,
    /C1a precondition: unexpected find_client_booking_overlaps/],
    ['X8 drift: overlap function ACL', `revoke execute on function public.find_client_booking_overlaps(uuid, timestamptz, integer) from authenticated;`,
      /C1a precondition: unexpected find_client_booking_overlaps ACL/],
  ]
  for (const [name, drift, expected] of drifts) {
    await t.test(`${name} aborts the migration, nothing applied`, () => {
      const r = withDrift(drift)
      assert.notEqual(r.code, 0, 'migration must fail')
      assert.match(r.stderr, expected)
      unchanged()
    })
  }

  for (const [name, rel] of [['X9 walk_requests', 'public.walk_requests'], ['X10 provider_dispatchable_walk_requests', VIEW]] as const) {
    await t.test(`${name}: a conflicting lock aborts within the 5s lock_timeout`, async () => {
      const holder = spawn('docker', ['exec', '-i', DB_CONTAINER, 'psql', '-X', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1'])
      holder.stdin.write(identityPrelude(L.nonce) + `begin; lock table ${rel} in access share mode; select pg_sleep(30); rollback;\n`)
      holder.stdin.end()
      try {
        let held = false
        for (let i = 0; i < 50 && !held; i++) {
          held = psqlOk(L, `select count(*) from pg_locks where relation = '${rel}'::regclass and granted and mode = 'AccessShareLock' and pid <> pg_backend_pid();`) !== '0'
          if (!held) await new Promise((r) => setTimeout(r, 100))
        }
        assert.ok(held, 'lock holder did not acquire its lock')
        const started = Date.now()
        const r = psql(L, `begin;\n${sql}\ncommit;\n`, { write: true })
        const elapsed = Date.now() - started
        assert.notEqual(r.code, 0)
        assert.match(r.stderr, /lock timeout/)
        assert.ok(elapsed < 15000, `took ${elapsed}ms`)
        t.diagnostic(`aborted after ${elapsed}ms`)
      } finally {
        holder.kill('SIGKILL')
        psql(L, "select pg_terminate_backend(pid) from pg_stat_activity where query like '%pg_sleep(30)%' and pid <> pg_backend_pid();", { write: true })
      }
      unchanged()
    })
  }
})

// Hotfix C1b migration atomicity, drift gates and bounded locking (sabotage; requires
// ALLOW_LAB_SABOTAGE=1). Uses the exact migration file from supabase/migrations, executed as
// one transaction the way the migration runner executes it. Every sabotage must leave the
// security fingerprint AND the C1b state (sql/c1b-state.sql: policies with exact expressions,
// RLS flags, effective privileges, overlap function mode/body/ACL, helpers) byte-identical.
//   before state (REGLI_SECURITY_LAB_C1B=before):
//     X1  failure after the last statement               -> full rollback
//     X2  drift: a walk_requests policy expression       -> precondition aborts, nothing applied
//     X3  drift: extra walk_requests policy              -> precondition aborts
//     X4  drift: dispatch_attempts policy expression     -> precondition aborts
//     X5  drift: a dispatch_candidates policy appears    -> precondition aborts
//     X6  drift: overlap function body                   -> precondition aborts
//     X7  drift: overlap function ACL (anon EXECUTE)     -> precondition aborts
//     X8  drift: is_admin() body                         -> precondition aborts
//     X9  drift: walk_requests RLS no longer forced      -> precondition aborts
//     X10 drift: column-level grant on walk_requests     -> precondition aborts
//     X11 a session holds a lock on walk_requests        -> aborts with lock timeout within the 5s bound
//     X12 a session holds a lock on dispatch_attempts    -> completes or aborts within the bound, never hangs
//   after state (REGLI_SECURITY_LAB_C1B=after):
//     X13 re-running the applied migration aborts at the preconditions, nothing changes

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import test from 'node:test'
import { DB_CONTAINER, REPO_ROOT, fingerprint, identityPrelude, lab as getLab, psql, psqlOk, readSql, type Lab } from './_guard.ts'

const MIGRATION = '2026121501_security_c1b_authenticated_booking_access.sql'
const FN = 'public.find_client_booking_overlaps(uuid,timestamptz,integer)'

test('Hotfix C1b migration atomicity and drift gates', async (t) => {
  const mode = process.env.REGLI_SECURITY_LAB_C1B
  if (mode !== 'before' && mode !== 'after') { t.skip('C1b suite not enabled (set REGLI_SECURITY_LAB_C1B=before|after)'); return }
  if (process.env.ALLOW_LAB_SABOTAGE !== '1') { t.skip('sabotage tests not enabled (set ALLOW_LAB_SABOTAGE=1)'); return }
  const lab = await getLab(t)
  if (!lab) return
  const L: Lab = lab
  const n = psqlOk(L, "select count(*) from pg_policies where schemaname = 'public' and tablename = 'walk_requests' and policyname = 'Walkers can update walk requests';")
  assert.equal(n === '1' ? 'before' : 'after', mode, `lab database is not in the C1b ${mode} state`)

  const sql = readFileSync(join(REPO_ROOT, 'supabase', 'migrations', MIGRATION), 'utf8')
  const snapshot = () => [fingerprint(L).join('\n'), psqlOk(L, readSql('c1b-state.sql'))].join('\n#\n')
  const base = snapshot()
  const unchanged = () => {
    assert.equal(snapshot(), base, 'database security state changed')
    assert.equal(psqlOk(L, "select current_setting('lock_timeout') || '/' || current_setting('statement_timeout');"), '0/0', 'SET LOCAL leaked')
  }
  const withDrift = (drift: string) => psql(L, `begin;\n${drift}\n${sql}\ncommit;\n`, { write: true })

  if (mode === 'after') {
    await t.test('X13 re-running the applied migration aborts at the preconditions, nothing changes', () => {
      const r = psql(L, `begin;\n${sql}\ncommit;\n`, { write: true })
      assert.notEqual(r.code, 0)
      assert.match(r.stderr, /C1b precondition: booking policies differ from the reviewed state/)
      unchanged()
    })
    return
  }

  await t.test('X1 failure after the last statement rolls back the whole file', () => {
    const r = psql(L, `begin;\n${sql}\ndo $x$ begin raise exception 'c1b sabotage X1'; end $x$;\ncommit;\n`, { write: true })
    assert.notEqual(r.code, 0)
    assert.match(r.stderr, /c1b sabotage X1/)
    assert.doesNotMatch(r.stderr, /C1b (pre|post)condition/)
    unchanged()
  })

  const drifts: Array<[string, string, RegExp]> = [
    ['X2 drift: a walk_requests policy expression', `alter policy wr_walker_select on public.walk_requests using (walker_id = auth.uid());`,
      /C1b precondition: booking policies differ from the reviewed state: missing walk_requests.wr_walker_select; unexpected walk_requests.wr_walker_select/],
    ['X3 drift: extra walk_requests policy', `create policy lab_c1b_extra on public.walk_requests for select to authenticated using (true);`,
      /C1b precondition: booking policies differ from the reviewed state: unexpected walk_requests.lab_c1b_extra/],
    ['X4 drift: dispatch_attempts policy expression', `alter policy dispatch_attempts_walker_select_own on public.dispatch_attempts using (true);`,
      /C1b precondition: booking policies differ from the reviewed state: missing dispatch_attempts.dispatch_attempts_walker_select_own; unexpected dispatch_attempts.dispatch_attempts_walker_select_own/],
    ['X5 drift: a dispatch_candidates policy appears', `create policy lab_c1b_cand on public.dispatch_candidates for select to authenticated using (true);`,
      /C1b precondition: booking policies differ from the reviewed state: unexpected dispatch_candidates.lab_c1b_cand/],
    ['X6 drift: overlap function body', `do $x$ declare d text := pg_get_functiondef('${FN}'::regprocedure);
      begin execute replace(d, '$function$', E'$function$\\n'); end $x$;`,
    /C1b precondition: unexpected find_client_booking_overlaps/],
    ['X7 drift: overlap function ACL (anon EXECUTE)', `grant execute on function ${FN} to anon;`,
      /C1b precondition: unexpected find_client_booking_overlaps ACL/],
    ['X8 drift: is_admin() body', `do $x$ declare d text := pg_get_functiondef('public.is_admin()'::regprocedure);
      begin execute replace(d, '$function$', E'$function$\\n'); end $x$;`,
    /C1b precondition: unexpected public.is_admin\(\)/],
    ['X9 drift: walk_requests RLS no longer forced', `alter table public.walk_requests no force row level security;`,
      /C1b precondition: walk_requests RLS is not enabled\+forced/],
    ['X10 drift: column-level grant on walk_requests', `grant update (notes) on public.walk_requests to anon;`,
      /C1b precondition: column-level grants exist on the booking tables/],
  ]
  for (const [name, drift, expected] of drifts) {
    await t.test(`${name} aborts the migration, nothing applied`, () => {
      const r = withDrift(drift)
      assert.notEqual(r.code, 0, 'migration must fail')
      assert.match(r.stderr, expected)
      unchanged()
    })
  }

  for (const [name, rel, mustTimeout] of [['X11 walk_requests', 'public.walk_requests', true], ['X12 dispatch_attempts', 'public.dispatch_attempts', false]] as const) {
    await t.test(`${name}: a conflicting lock is bounded by the 5s lock_timeout`, async () => {
      const holder = spawn('docker', ['exec', '-i', DB_CONTAINER, 'psql', '-X', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1'])
      holder.stdin.write(identityPrelude(L.nonce) + `begin; lock table ${rel} in access exclusive mode; select pg_sleep(30); rollback;\n`)
      holder.stdin.end()
      try {
        let held = false
        for (let i = 0; i < 50 && !held; i++) {
          held = psqlOk(L, `select count(*) from pg_locks where relation = '${rel}'::regclass and granted and mode = 'AccessExclusiveLock' and pid <> pg_backend_pid();`) !== '0'
          if (!held) await new Promise((r) => setTimeout(r, 100))
        }
        assert.ok(held, 'lock holder did not acquire its lock')
        const started = Date.now()
        // Applied and rolled back: only the lock behaviour is under test.
        const r = psql(L, `begin;\n${sql}\nrollback;\n`, { write: true })
        const elapsed = Date.now() - started
        if (mustTimeout || r.code !== 0) {
          assert.notEqual(r.code, 0)
          assert.match(r.stderr, /lock timeout/)
        }
        assert.ok(elapsed < 15000, `took ${elapsed}ms`)
        t.diagnostic(`${r.code === 0 ? 'completed' : 'aborted (lock timeout)'} after ${elapsed}ms`)
      } finally {
        holder.kill('SIGKILL')
        psql(L, "select pg_terminate_backend(pid) from pg_stat_activity where query like '%pg_sleep(30)%' and pid <> pg_backend_pid();", { write: true })
      }
      unchanged()
    })
  }
})

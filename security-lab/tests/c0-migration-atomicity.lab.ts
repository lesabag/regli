// Hotfix C0 migration atomicity and bounded locking (sabotage; C0 before state only,
// requires ALLOW_LAB_SABOTAGE=1). The file runs as one transaction exactly as the
// migration runner executes it; every sabotage must leave the security fingerprint, the
// view definition and the function ACLs byte-identical.
//   X1 failure after the last statement   -> full rollback
//   X2 failing precondition (drifted view) -> nothing applied
//   X3 a session holds a lock on the view  -> aborts with 55P03 within the 5s bound

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import test from 'node:test'
import { DB_CONTAINER, REPO_ROOT, fingerprint, identityPrelude, lab as getLab, psql, psqlOk, type Lab } from './_guard.ts'

const MIGRATION = '2026120901_security_c0_dispatch_authorization.sql'

test('Hotfix C0 migration atomicity', async (t) => {
  if (process.env.REGLI_SECURITY_LAB_C0 !== 'before') { t.skip('needs the unapplied C0 migration (REGLI_SECURITY_LAB_C0=before)'); return }
  if (process.env.ALLOW_LAB_SABOTAGE !== '1') { t.skip('sabotage tests not enabled (set ALLOW_LAB_SABOTAGE=1)'); return }
  const lab = await getLab(t)
  if (!lab) return
  const L: Lab = lab
  const sql = readFileSync(join(REPO_ROOT, 'supabase', 'migrations', MIGRATION), 'utf8')
  const snapshot = () => [
    fingerprint(L).join('\n'),
    psqlOk(L, "select pg_get_viewdef('public.active_dispatch_offers'::regclass, true) || coalesce(reloptions::text, '') || relacl::text from pg_class where oid = 'public.active_dispatch_offers'::regclass;"),
  ].join('\n#\n')
  const base = snapshot()

  await t.test('X1 failure after the last statement rolls back the whole file', () => {
    const r = psql(L, `begin;\n${sql}\ndo $x$ begin raise exception 'c0 sabotage X1'; end $x$;\ncommit;\n`, { write: true })
    assert.notEqual(r.code, 0)
    assert.match(r.stderr, /c0 sabotage X1/)
    assert.equal(snapshot(), base)
  })

  await t.test('X2 drifted view definition fails the precondition, nothing applied', () => {
    // Inside one transaction: drift the view (ends with ORDER BY), then run the migration.
    const r = psql(L, `begin;
do $x$ begin execute 'create or replace view public.active_dispatch_offers as '
  || btrim(pg_get_viewdef('public.active_dispatch_offers'::regclass, true), E' \\n\\t;') || ' ORDER BY 1'; end $x$;
${sql}
commit;
`, { write: true })
    assert.notEqual(r.code, 0)
    assert.match(r.stderr, /C0 precondition: unexpected active_dispatch_offers definition/)
    assert.equal(snapshot(), base)
  })

  await t.test('X3 a conflicting lock aborts within the 5s lock_timeout', async () => {
    const holder = spawn('docker', ['exec', '-i', DB_CONTAINER, 'psql', '-X', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1'])
    holder.stdin.write(identityPrelude(L.nonce) + 'begin; lock table public.active_dispatch_offers in access share mode; select pg_sleep(30); rollback;\n')
    holder.stdin.end()
    try {
      for (let i = 0; i < 50; i++) {
        const held = psqlOk(L, `select count(*) from pg_locks where relation = 'public.active_dispatch_offers'::regclass and granted and mode = 'AccessShareLock';`)
        if (held !== '0') break
        await new Promise((r) => setTimeout(r, 100))
      }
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
    assert.equal(snapshot(), base)
    assert.equal(psqlOk(L, "select current_setting('lock_timeout') || '/' || current_setting('statement_timeout');"), '0/0', 'SET LOCAL did not leak')
  })
})

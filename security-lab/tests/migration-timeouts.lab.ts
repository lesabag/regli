// Bounded locking for Hotfix A, under the REAL migration runner (`supabase migration up --local`,
// scrubbed environment, so no PGOPTIONS can influence the result).
//   L0 (both)   the migration starts with SET LOCAL lock_timeout '5s' / statement_timeout '60s'
//   L1 (before) both settings are in effect during the migration's own DDL (probe event trigger
//               raises with current_setting() at CREATE TRIGGER), while a plain CLI session has
//               the server defaults; the file rolls back completely
//   L2 (before) a concurrent writer holding a conflicting lock on public.profiles makes the
//               migration abort with a lock timeout after ~5s, with no partial changes
//   L3 (after)  SET LOCAL does not leak: in the same runner session, the next migration's
//               transaction sees the defaults again; no role/database settings are persisted
// L1/L2 sabotage the lab: before mode + ALLOW_LAB_SABOTAGE=1.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import {
  assertMatchesExpected, DB_CONTAINER, EXPECTED_STATE, fingerprint, HOTFIX_A, identityPrelude, lab as getLab,
  labCli, psqlOk, REPO_ROOT, scrubbedEnv, state, WORK, type Lab, type Outcome,
} from './_guard.ts'

const SET_LOCAL_LINES = ["SET LOCAL lock_timeout = '5s';", "SET LOCAL statement_timeout = '60s';"]
const MIGRATIONS = join(WORK, 'supabase', 'migrations')

function hotfixStatements(): string[] {
  const sql = readFileSync(join(REPO_ROOT, 'supabase', 'migrations', HOTFIX_A), 'utf8')
  return sql.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('--'))
}

function assertNothingApplied(lab: Lab, f0: string[]) {
  const s = state(lab)
  for (const [k, v] of Object.entries(EXPECTED_STATE.before)) assert.equal(s[k], v, `rollback incomplete: ${k}=${s[k]}`)
  assert.equal(s.anon_direct_acl, 'true', 'wallet ACL revokes were not rolled back')
  assert.equal(s.search_path_5arg, 'unset', 'ALTER FUNCTION search_path was not rolled back')
  assert.deepEqual(fingerprint(lab), f0, 'lab fingerprint changed')
}

function sleep(ms: number) { return new Promise((r) => setTimeout(r, ms)) }

function runMigrationAsync(): Promise<{ code: number; out: string; ms: number }> {
  return new Promise((resolve) => {
    const t0 = Date.now()
    const p = spawn('supabase', ['--workdir', WORK, 'migration', 'up', '--local'], { env: scrubbedEnv() })
    let out = ''
    p.stdout.on('data', (d) => { out += d })
    p.stderr.on('data', (d) => { out += d })
    p.on('close', (code) => resolve({ code: code ?? -1, out, ms: Date.now() - t0 }))
  })
}

test('Hotfix A bounded migration locks', async (t) => {
  const lab = await getLab(t)
  if (!lab) return
  const outcomes: Outcome[] = []

  await t.test('L0 migration begins with transaction-local lock and statement timeouts', () => {
    assert.deepEqual(hotfixStatements().slice(0, 2), SET_LOCAL_LINES)
    outcomes.push({ suite: 'timeouts', id: 'L0', observed: 'PASS' })
  })

  if (lab.mode === 'before') {
    if (process.env.ALLOW_LAB_SABOTAGE !== '1') { t.skip('sabotage tests not enabled (set ALLOW_LAB_SABOTAGE=1)'); return }
    const staged = readFileSync(join(MIGRATIONS, HOTFIX_A))
    assert.ok(staged.equals(readFileSync(join(REPO_ROOT, 'supabase', 'migrations', HOTFIX_A))), 'staged hotfix differs from repository file')
    const f0 = fingerprint(lab)

    await t.test('L1 both settings are in effect during the migration DDL (real runner)', () => {
      const plain = labCli(['db', 'query', '--local', '-o', 'json',
        "select current_setting('lock_timeout') as lt, current_setting('statement_timeout') as st"])
      assert.equal(plain.code, 0, plain.stderr)
      assert.match(plain.stdout, /"lt":\s*"0"/, 'plain CLI session should have no lock_timeout')
      assert.match(plain.stdout, /"st":\s*"0"/, 'plain CLI session should have no statement_timeout')

      psqlOk(lab, `create function security_lab.timeout_probe() returns event_trigger language plpgsql as $p$
begin
  if tg_tag = 'CREATE TRIGGER' then
    raise exception 'TIMEOUT-PROBE lock_timeout=% statement_timeout=%',
      current_setting('lock_timeout'), current_setting('statement_timeout');
  end if;
end $p$;
create event trigger lab_timeout_probe on ddl_command_end execute function security_lab.timeout_probe();`,
      { write: true, user: 'supabase_admin' })
      try {
        const r = labCli(['migration', 'up', '--local'])
        assert.notEqual(r.code, 0, 'probe should abort the migration')
        assert.match(r.stdout + r.stderr, /TIMEOUT-PROBE lock_timeout=5s statement_timeout=1min/)
      } finally {
        psqlOk(lab, 'drop event trigger if exists lab_timeout_probe; drop function if exists security_lab.timeout_probe();',
          { write: true, user: 'supabase_admin' })
      }
      assertNothingApplied(lab, f0)
      outcomes.push({ suite: 'timeouts', id: 'L1', observed: 'ENFORCED' })
    })

    await t.test('L2 lock contention aborts within lock_timeout with no partial changes', async () => {
      const holder = spawn('docker', ['exec', '-i', '-e', 'PGAPPNAME=lab_lock_holder', DB_CONTAINER, 'psql', '-X', '-U', 'postgres',
        '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-q'], { env: scrubbedEnv(), stdio: ['pipe', 'ignore', 'pipe'] })
      holder.stdin.end(identityPrelude(lab.nonce) +
        'begin; lock table public.profiles in row exclusive mode; select pg_sleep(60); rollback;\n')
      const holderExit = new Promise<void>((r) => holder.on('close', () => r()))
      const heldSql = `select count(*) from pg_locks l join pg_stat_activity a using (pid)
        where a.application_name = 'lab_lock_holder' and l.relation = 'public.profiles'::regclass
          and l.granted and l.mode = 'RowExclusiveLock';`
      try {
        let held = false
        for (let i = 0; i < 40 && !held; i++) { held = psqlOk(lab, heldSql) === '1'; if (!held) await sleep(250) }
        assert.ok(held, 'lock holder did not acquire its lock')

        const run = runMigrationAsync()
        let blocked = ''
        for (let i = 0; i < 40 && !blocked; i++) {
          await sleep(250)
          blocked = psqlOk(lab, `select left(regexp_replace(query, '\\s+', ' ', 'g'), 60) from pg_stat_activity
            where wait_event_type = 'Lock' and application_name <> 'lab_lock_holder' limit 1;`)
        }
        const r = await run
        assert.notEqual(r.code, 0, 'migration must not succeed while the lock is held')
        assert.match(r.out, /lock timeout/i, 'migration must fail with a lock timeout')
        assert.match(blocked, /^create trigger zzz_profiles_guard_privileged_columns/i,
          `the statement waiting on the lock should be CREATE TRIGGER (saw: ${blocked || 'none'})`)
        assert.ok(r.ms >= 4500 && r.ms < 20000, `runner gave up after ${r.ms}ms (expected ~5s + CLI overhead)`)
        assert.equal(psqlOk(lab, heldSql), '1', 'holder must still hold its lock: the migration gave up, not the writer')
        t.diagnostic(`migration aborted after ${r.ms}ms; blocked statement: ${blocked}`)
      } finally {
        psqlOk(lab, "select count(pg_terminate_backend(pid)) from pg_stat_activity where application_name = 'lab_lock_holder';")
        await holderExit
      }
      assertNothingApplied(lab, f0)
      outcomes.push({ suite: 'timeouts', id: 'L2', observed: 'ABORTED_WITHIN_TIMEOUT' })
    })
  } else {
    await t.test('L3 transaction-local settings do not leak into the next transaction (same runner session)', () => {
      const v1 = '29991231000001'
      const v2 = '29991231000002'
      const f1 = join(MIGRATIONS, `${v1}_lab_set_local_probe.sql`)
      const f2 = join(MIGRATIONS, `${v2}_lab_leak_probe.sql`)
      const settings0 = psqlOk(lab, "select coalesce(string_agg(setdatabase || ':' || setrole || ':' || array_to_string(setconfig, ','), ';' order by setdatabase, setrole), '') from pg_db_role_setting;")
      const f0 = fingerprint(lab)
      writeFileSync(f1, `${SET_LOCAL_LINES.join('\n')}
create temp table lab_probe_session as select pg_backend_pid() as pid;
do $p$ begin
  if current_setting('lock_timeout') <> '5s' or current_setting('statement_timeout') <> '1min' then
    raise exception 'probe: SET LOCAL not in effect';
  end if;
end $p$;
`, { mode: 0o600 })
      writeFileSync(f2, `do $p$ begin
  raise exception 'LEAK-PROBE lock_timeout=% statement_timeout=% same_session=%',
    current_setting('lock_timeout'), current_setting('statement_timeout'),
    (to_regclass('pg_temp.lab_probe_session') is not null);
end $p$;
`, { mode: 0o600 })
      try {
        const r = labCli(['migration', 'up', '--local'])
        assert.notEqual(r.code, 0, 'leak probe is expected to raise')
        assert.match(r.stdout + r.stderr, /LEAK-PROBE lock_timeout=0 statement_timeout=0 same_session=t(rue)?\b/)
        assert.equal(psqlOk(lab, `select string_agg(version, ',' order by version) from supabase_migrations.schema_migrations where version in ('${v1}', '${v2}');`),
          v1, 'first probe must have committed on its own and the second must not')
      } finally {
        rmSync(f1, { force: true })
        rmSync(f2, { force: true })
        psqlOk(lab, `delete from supabase_migrations.schema_migrations where version in ('${v1}', '${v2}');`, { write: true })
      }
      const fresh = psqlOk(lab, "select current_setting('lock_timeout') || ' ' || current_setting('statement_timeout');")
      assert.equal(fresh, '0 0', 'a new session must have the server defaults')
      assert.equal(psqlOk(lab, "select coalesce(string_agg(setdatabase || ':' || setrole || ':' || array_to_string(setconfig, ','), ';' order by setdatabase, setrole), '') from pg_db_role_setting;"),
        settings0, 'role/database settings must be unchanged')
      assert.deepEqual(fingerprint(lab), f0)
      outcomes.push({ suite: 'timeouts', id: 'L3', observed: 'NOT_LEAKED' })
    })
  }

  await t.test(`recorded outcomes match expected/hotfix-a-${lab.mode}.txt`, () => {
    assertMatchesExpected(lab.mode, 'timeouts', outcomes)
  })
})

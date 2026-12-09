// Permanent regression checks around the profile guard and the wallet RPC.
// They protect Hotfix A against later changes that would silently bypass it:
//   - SECURITY DEFINER code (or triggers fired from it) writing profiles
//   - BEFORE triggers that fire after the guard and edit NEW
//   - API roles able to stop triggers from firing
//   - wallet RPC privileges drifting back
//   - the migration file being edited, or gaining transaction control statements
// Detectors are self-tested with canaries inside rolled-back transactions.

import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import {
  assertIsolation, assertMatchesExpected, fingerprint, HOTFIX_A, LAB_ROOT, lab as getLab, psql, psqlOk, readSql,
  REPO_ROOT, rows, WORK, type Lab, type Mode, type Outcome,
} from './_guard.ts'

const GUARD_TRIGGER_DEF =
  'CREATE TRIGGER zzz_profiles_guard_privileged_columns BEFORE INSERT OR UPDATE ON public.profiles FOR EACH ROW ' +
  'EXECUTE FUNCTION guard_profile_privileged_columns() enabled=O when=false columns='
const GUARD_FUNCTION = 'secdef=false owner=postgres cfg=search_path="" md5=9f66dd133c3d74d5795e2cff09cbd50c anon=false auth=false'
const WALLET: Record<Mode, string> = {
  before: 'secdef=true owner=postgres cfg=- anon=true auth=true svc=true public=true',
  after: 'secdef=true owner=postgres cfg=search_path="" anon=false auth=false svc=true public=false',
}
const PROFILE_BEFORE_TRIGGERS: Record<Mode, string> = {
  before: 'profiles_set_timestamp:O,set_profiles_updated_at:O',
  after: 'profiles_set_timestamp:O,set_profiles_updated_at:O,zzz_profiles_guard_privileged_columns:O',
}

function invariants(lab: Lab): Map<string, string[]> {
  const m = new Map<string, string[]>()
  for (const line of rows(psqlOk(lab, readSql('guard-invariants.sql')))) {
    const i = line.indexOf(' | ')
    const k = line.slice(0, i)
    m.set(k, [...(m.get(k) ?? []), line.slice(i + 3)])
  }
  return m
}

function expectedLines(file: string): string[] {
  return readFileSync(join(LAB_ROOT, 'expected', file), 'utf8').split('\n').filter((l) => l && !l.startsWith('#'))
}

test('Hotfix A regression invariants', async (t) => {
  const lab = await getLab(t)
  if (!lab) return
  const mode = lab.mode
  const outcomes: Outcome[] = []
  const check = async (id: string, name: string, fn: () => void) => {
    let passed = false
    await t.test(`${id} ${name}`, () => { fn(); passed = true })
    outcomes.push({ suite: 'regression', id, observed: passed ? 'PASS' : 'FAIL' })
  }

  await check('R1', 'migration file is byte-identical to the approved, tested version', () => {
    const approved = expectedLines('approved-migrations.sha256').find((l) => l.endsWith(`  ${HOTFIX_A}`))
    assert.ok(approved, 'approved checksum missing')
    const sha = createHash('sha256').update(readFileSync(join(REPO_ROOT, 'supabase', 'migrations', HOTFIX_A))).digest('hex')
    assert.equal(sha, approved.split(/\s+/)[0])
  })

  await check('R2', 'migration contains no transaction control or non-transactional DDL', () => {
    const sql = readFileSync(join(REPO_ROOT, 'supabase', 'migrations', HOTFIX_A), 'utf8')
      .replace(/--.*$/gm, '').replace(/\$\$[\s\S]*?\$\$/g, '$$$$')
    assert.doesNotMatch(sql, /^\s*(begin|commit|rollback|end|start\s+transaction|savepoint)\b/im)
    assert.doesNotMatch(sql, /\b(concurrently|vacuum)\b/i)
  })

  await check('R3', 'no SECURITY DEFINER / foreign-trigger / late-trigger guard bypass exists', () => {
    const v = [...invariants(lab).entries()].filter(([k]) => k.startsWith('violation:'))
    assert.deepEqual(v, [])
  })

  await check('R4', 'bypass detectors flag canaries (rolled back)', () => {
    const out = psqlOk(lab, `begin;
create function public.lab_canary_definer() returns void language plpgsql security definer
  as $c$ begin update public.profiles set full_name = full_name where false; end $c$;
create function public.lab_canary_trigger_fn() returns trigger language plpgsql
  as $c$ begin insert into public.profiles (id, role) values (new.id, 'client'); return new; end $c$;
create trigger lab_canary_foreign after insert on public.walk_requests for each row execute function public.lab_canary_trigger_fn();
create function public.lab_canary_late_fn() returns trigger language plpgsql as $c$ begin return new; end $c$;
create trigger zzzz_lab_canary_late before update on public.profiles for each row execute function public.lab_canary_late_fn();
create function public.lab_canary_role() returns void language plpgsql security definer
  as $c$ begin set local session_replication_role = replica; end $c$;
${readSql('guard-invariants.sql')}
rollback;`, { write: true })
    const v = rows(out).filter((l) => l.startsWith('violation:')).sort()
    assert.deepEqual(v, [
      'violation:before_trigger_after_guard | zzzz_lab_canary_late',
      'violation:definer_trigger_or_role_control | lab_canary_role()',
      'violation:definer_writes_profiles | lab_canary_definer() owner=postgres',
      'violation:foreign_trigger_writes_profiles | walk_requests.lab_canary_foreign fn=lab_canary_trigger_fn()',
    ])
    assert.equal(psqlOk(lab, "select count(*) from pg_proc where proname like 'lab\\_canary%';"), '0', 'canaries leaked')
  })

  await check('R5', 'exposed definer functions with dynamic SQL match the reviewed allowlist', () => {
    assert.deepEqual((invariants(lab).get('info:exposed_definer_dynamic_sql') ?? []).sort(),
      expectedLines('definer-dynamic-sql.txt').sort())
  })

  await check('R6', 'anon/authenticated are not members of a privileged role', () => {
    assert.deepEqual(invariants(lab).get('info:api_role_privileged_membership'), ['none'])
  })

  await check('R7', 'API roles cannot stop triggers from firing', () => {
    for (const role of ['anon', 'authenticated']) {
      const a = psql(lab, `begin; set local role ${role}; set local session_replication_role = replica; rollback;`, { write: true })
      assert.notEqual(a.code, 0)
      assert.match(a.stderr, /permission denied to set parameter "session_replication_role"/)
      const b = psql(lab, `begin; set local role ${role}; alter table public.profiles disable trigger all; rollback;`, { write: true })
      assert.notEqual(b.code, 0)
      assert.match(b.stderr, /must be owner of table profiles/)
    }
  })

  await check('R8', `both wallet RPC overloads have the expected ${mode}-fix effective privileges`, () => {
    const inv = invariants(lab)
    const keys = [...inv.keys()].filter((k) => k.startsWith('info:wallet_rpc ')).sort()
    assert.deepEqual(keys, [
      'info:wallet_rpc credit_walker_wallet(uuid,uuid,numeric,text)',
      'info:wallet_rpc credit_walker_wallet(uuid,uuid,numeric,text,text)',
    ])
    for (const k of keys) assert.deepEqual(inv.get(k), [WALLET[mode]], k)
  })

  await check('R9', `profiles BEFORE ROW triggers are exactly the reviewed set (${mode})`, () => {
    assert.deepEqual(invariants(lab).get('info:profiles_before_row_triggers'), [PROFILE_BEFORE_TRIGGERS[mode]])
  })

  if (mode === 'after') {
    await check('R10', 'guard trigger: BEFORE INSERT OR UPDATE, FOR EACH ROW, enabled, no WHEN, no column list', () => {
      assert.deepEqual(invariants(lab).get('info:guard_trigger'), [GUARD_TRIGGER_DEF])
    })

    await check('R11', 'guard function: SECURITY INVOKER, pinned search_path, reviewed body, not executable by API roles', () => {
      assert.deepEqual(invariants(lab).get('info:guard_function'), [GUARD_FUNCTION])
    })

    await check('R12', 'guard sees changes made by earlier BEFORE triggers (runtime, rolled back)', () => {
      const u = randomUUID()
      const setup = `begin;
insert into auth.users (id) values ('${u}');
insert into public.profiles (id, role) values ('${u}', 'client');`
      const asUser = `set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"${u}","role":"authenticated"}', true);
select set_config('request.jwt.claim.sub', '${u}', true);
update public.profiles set full_name = 'probe' where id = '${u}';`
      const control = psql(lab, `${setup}\n${asUser}\nrollback;`, { write: true })
      assert.equal(control.code, 0, `control update failed: ${control.stderr}`)
      assert.match(control.stdout, /^UPDATE 1$/m, 'control: RLS must admit the user update')
      const probe = psql(lab, `${setup}
create function public.lab_probe_escalate() returns trigger language plpgsql
  as $p$ begin new.role := 'admin'; new.is_admin := true; return new; end $p$;
create trigger aaa_lab_probe_escalate before update on public.profiles for each row execute function public.lab_probe_escalate();
${asUser}
rollback;`, { write: true })
      assert.notEqual(probe.code, 0, 'escalation by an earlier trigger was not blocked')
      assert.match(probe.stderr, /profiles: role change not permitted/)
    })

    await check('R13', 'migration recorded once; fingerprint changed by exactly the reviewed delta', () => {
      assert.equal(psqlOk(lab, "select count(*) from supabase_migrations.schema_migrations where version = '2026120701';"), '1')
      const restored = new Set(readFileSync(join(WORK, 'fingerprint-restored.txt'), 'utf8').split('\n').filter(Boolean))
      const now = new Set(fingerprint(lab))
      if (process.env.REGLI_SECURITY_LAB_BASELINE === 'baseline-c0') {
        // Post-Hotfix-A baseline: Hotfix A is already in the restored schema. Prove the
        // restored state is exactly the pre-fix baseline + the reviewed delta, and that
        // every Hotfix A line is still present unchanged now.
        const pre = new Set(readFileSync(join(LAB_ROOT, 'baseline', 'remote-fingerprint.txt'), 'utf8').split('\n').filter(Boolean))
        const hotfixDelta = [
          ...[...pre].filter((l) => !restored.has(l)).map((l) => `- ${l}`),
          ...[...restored].filter((l) => !pre.has(l)).map((l) => `+ ${l}`),
        ].sort()
        assert.deepEqual(hotfixDelta, expectedLines('hotfix-a-fingerprint-delta.txt').sort())
        for (const l of expectedLines('hotfix-a-fingerprint-delta.txt').filter((x) => x.startsWith('+ '))) {
          assert.ok(now.has(l.slice(2)), `Hotfix A line no longer present: ${l}`)
        }
        return
      }
      const delta = [
        ...[...restored].filter((l) => !now.has(l)).map((l) => `- ${l}`),
        ...[...now].filter((l) => !restored.has(l)).map((l) => `+ ${l}`),
      ].sort()
      assert.deepEqual(delta, expectedLines('hotfix-a-fingerprint-delta.txt').sort())
    })
  }

  await check('R14', 'lab isolation: no outbound integration paths or queued calls', () => assertIsolation(lab))

  await t.test(`recorded checks match expected/hotfix-a-${mode}.txt`, () => {
    assertMatchesExpected(mode, 'regression', outcomes)
  })
})

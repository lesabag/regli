// Hotfix A atomicity under the REAL migration runner (`supabase migration up --local`).
// Sabotages the lab so the migration fails, then proves nothing from the file was
// left behind, and restores the lab to its exact prior fingerprint.
//   A1: precondition failure  (unexpected extra credit_walker_wallet overload)
//   A2: postcondition failure (anon inherits EXECUTE through a helper role). This
//       fails AFTER the revokes, ALTERs, CREATE FUNCTION and CREATE TRIGGER ran, so
//       it proves whole-file rollback.
// Before-fix mode only; destructive to the lab, so requires ALLOW_LAB_SABOTAGE=1.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import test from 'node:test'
import {
  assertMatchesExpected, EXPECTED_STATE, fingerprint, HOTFIX_A, LAB_ROOT, lab as getLab, labCli, psqlOk, state,
  type Lab, type Outcome,
} from './_guard.ts'

function stage() {
  // Reuses the approval + checksum checks of the apply script; does not apply.
  const r = spawnSync(join(LAB_ROOT, 'scripts', 'apply-migration.sh'), [HOTFIX_A, '--stage-only'], { encoding: 'utf8' })
  assert.equal(r.status, 0, `staging failed: ${r.stderr}`)
}

function migrateExpectingFailure(): string {
  const r = labCli(['migration', 'up', '--local'])
  assert.notEqual(r.code, 0, 'migration unexpectedly succeeded under sabotage')
  return r.stdout + r.stderr
}

function assertNothingApplied(lab: Lab) {
  const s = state(lab)
  for (const [k, v] of Object.entries(EXPECTED_STATE.before)) assert.equal(s[k], v, `rollback incomplete: ${k}=${s[k]}`)
  assert.equal(s.anon_direct_acl, 'true', 'wallet ACL revokes were not rolled back')
  assert.equal(s.search_path_5arg, 'unset', 'ALTER FUNCTION search_path was not rolled back')
  assert.equal(psqlOk(lab, "select count(*) from pg_trigger where tgname = 'zzz_profiles_guard_privileged_columns';"), '0')
}

test('Hotfix A migration atomicity (real migration runner)', async (t) => {
  const lab = await getLab(t)
  if (!lab) return
  if (lab.mode !== 'before') { t.skip('atomicity needs the unapplied migration (before-fix mode)'); return }
  if (process.env.ALLOW_LAB_SABOTAGE !== '1') { t.skip('sabotage tests not enabled (set ALLOW_LAB_SABOTAGE=1)'); return }

  stage()
  const f0 = fingerprint(lab)
  const outcomes: Outcome[] = []

  await t.test('A1 precondition failure rolls back the whole file', () => {
    psqlOk(lab, "create function public.credit_walker_wallet(p uuid) returns boolean language sql as 'select false';", { write: true })
    try {
      const out = migrateExpectingFailure()
      assert.match(out, /Hotfix A precondition: 1 unexpected credit_walker_wallet overload/)
      assertNothingApplied(lab)
    } finally {
      psqlOk(lab, 'drop function if exists public.credit_walker_wallet(uuid);', { write: true })
    }
    assert.deepEqual(fingerprint(lab), f0, 'lab fingerprint not restored after A1')
    outcomes.push({ suite: 'atomicity', id: 'A1', observed: 'ROLLED_BACK' })
  })

  await t.test('A2 postcondition failure rolls back revokes, function and trigger', () => {
    psqlOk(lab, `create role lab_exec_sink nologin;
grant execute on function public.credit_walker_wallet(uuid, uuid, numeric, text, text) to lab_exec_sink;
grant lab_exec_sink to anon;`, { write: true, user: 'supabase_admin' })
    try {
      const out = migrateExpectingFailure()
      assert.match(out, /Hotfix A postcondition: credit_walker_wallet\(uuid,uuid,numeric,text,text\) still executable by anon\/authenticated/)
      assertNothingApplied(lab)
    } finally {
      psqlOk(lab, `revoke lab_exec_sink from anon;
revoke execute on function public.credit_walker_wallet(uuid, uuid, numeric, text, text) from lab_exec_sink;
drop role if exists lab_exec_sink;`, { write: true, user: 'supabase_admin' })
    }
    assert.equal(psqlOk(lab, "select count(*) from pg_roles where rolname = 'lab_exec_sink';"), '0')
    assert.deepEqual(fingerprint(lab), f0, 'lab fingerprint not restored after A2')
    outcomes.push({ suite: 'atomicity', id: 'A2', observed: 'ROLLED_BACK' })
  })

  await t.test('recorded outcomes match expected/hotfix-a-before.txt (2 cases)', () => {
    assertMatchesExpected('before', 'atomicity', outcomes)
  })
})

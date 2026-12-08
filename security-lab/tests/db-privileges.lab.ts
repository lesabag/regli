// Hotfix A database-level runtime privilege tests (6 cases): call the wallet RPC
// overloads directly in SQL under each API role. Each case runs in its own
// transaction with a synthetic walker fixture and is rolled back; the session first
// verifies the lab instance identity.

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { assertMatchesExpected, lab as getLab, psql, type Outcome } from './_guard.ts'

type Case = { id: string; name: string; role: 'anon' | 'authenticated' | 'service_role'; arity: 4 | 5; before: string; after: string }

const CASES: Case[] = [
  { id: 'S2.1', name: 'SQL anon -> 4-arg (ambiguous: uncallable by anyone)', role: 'anon', arity: 4, before: 'DENIED', after: 'DENIED' },
  { id: 'S2.2', name: 'SQL anon -> 5-arg', role: 'anon', arity: 5, before: 'ALLOWED', after: 'DENIED' },
  { id: 'S2.3', name: 'SQL authenticated -> 4-arg (ambiguous)', role: 'authenticated', arity: 4, before: 'DENIED', after: 'DENIED' },
  { id: 'S2.4', name: 'SQL authenticated -> 5-arg', role: 'authenticated', arity: 5, before: 'ALLOWED', after: 'DENIED' },
  { id: 'S2.5', name: 'SQL service_role -> 4-arg (ambiguous)', role: 'service_role', arity: 4, before: 'DENIED', after: 'DENIED' },
  { id: 'S2.6', name: 'SQL service_role -> 5-arg', role: 'service_role', arity: 5, before: 'ALLOWED', after: 'ALLOWED' },
]

test('Hotfix A wallet RPC privileges (SQL role switch)', async (t) => {
  const lab = await getLab(t)
  if (!lab) return
  const outcomes: Outcome[] = []

  for (const c of CASES) {
    await t.test(`${c.id} ${c.name}`, () => {
      const w = randomUUID()
      const call = c.arity === 4
        ? `select public.credit_walker_wallet('${w}'::uuid, null::uuid, 1::numeric, 'sql-4arg'::text)`
        : `select public.credit_walker_wallet('${w}'::uuid, null::uuid, 1::numeric, 'ils'::text, 'sql-5arg'::text)`
      const r = psql(lab, `begin;
insert into auth.users (id) values ('${w}');
insert into public.profiles (id, role) values ('${w}', 'walker');
set local role ${c.role};
${call};
reset role;
select 'credits=' || count(*) from public.wallet_transactions where walker_id = '${w}';
rollback;
`, { write: true })
      const observed = r.code === 0 ? 'ALLOWED' : 'DENIED'
      outcomes.push({ suite: 'sql', id: c.id, observed })
      const expected = lab.mode === 'before' ? c.before : c.after
      assert.equal(observed, expected, `${c.id}: ${r.stderr.match(/ERROR:.*/)?.[0] ?? 'no error'}`)
      // Stronger than the original harness: the denial reason must be the intended one.
      if (c.arity === 4) assert.match(r.stderr, /is not unique/, '4-arg call must fail only because of overload ambiguity')
      if (observed === 'DENIED' && c.arity === 5) assert.match(r.stderr, /permission denied for function credit_walker_wallet/)
      if (observed === 'ALLOWED') assert.match(r.stdout, /credits=1\b/, 'allowed call must actually credit the wallet')
    })
  }

  await t.test(`recorded outcomes match expected/hotfix-a-${lab.mode}.txt (6 cases)`, () => {
    assertMatchesExpected(lab.mode, 'sql', outcomes)
  })
})

// Hotfix C0: caller authorization for start-dispatch, advance-dispatch,
// run-scheduled-dispatch and generate-recurring-bookings.
//
// Runs the real handlers (supabase/functions/<name>/index.ts) under Node via
// tests/helpers/edge-harness.ts: synthetic users and rows, in-memory Auth/PostgREST,
// a recording Stripe mock, and no external network.

import assert from 'node:assert/strict'
import { after, beforeEach, describe, test } from 'node:test'
import {
  ANON_KEY,
  CRON_SERVICE_ROLE_JWT,
  FORGED_SERVICE_ROLE_JWT,
  RUNTIME_SERVICE_KEY,
  fakeJwt,
  invoke,
  loadEdgeFunction,
  recorded,
  resetHarness,
  type Row,
} from './helpers/edge-harness.ts'
import {
  constantTimeEqual,
  evaluateUserStartDispatch,
  resolveEdgeCaller,
  unverifiedJwtRole,
} from '../supabase/functions/_shared/edgeAuth.ts'

const CLIENT_A = '00000000-0000-4000-8000-00000000000a'
const CLIENT_B = '00000000-0000-4000-8000-00000000000b'
const TOKEN_A = fakeJwt({ role: 'authenticated', sub: CLIENT_A }, 'client-a')
const TOKEN_B = fakeJwt({ role: 'authenticated', sub: CLIENT_B }, 'client-b')
const FORGED_USER_TOKEN = fakeJwt({ role: 'authenticated', sub: CLIENT_A }, 'forged-user')

const R_OPEN = '10000000-0000-4000-8000-000000000001'
const R_ACTIVE = '10000000-0000-4000-8000-000000000002'
const R_UNPAID = '10000000-0000-4000-8000-000000000003'
const R_SCHED_LATER = '10000000-0000-4000-8000-000000000004'
const R_SCHED_DUE = '10000000-0000-4000-8000-000000000005'
const R_UNKNOWN = '10000000-0000-4000-8000-0000000000ff'
const SERIES_A = '20000000-0000-4000-8000-00000000000a'
const INJECTED_WALKER = '30000000-0000-4000-8000-0000000000ee'

const inMinutes = (m: number) => new Date(Date.now() + m * 60_000).toISOString()

function walkRequest(id: string, overrides: Row = {}): Row {
  return {
    id,
    client_id: CLIENT_A,
    status: 'open',
    walker_id: null,
    booking_timing: 'asap',
    scheduled_for: null,
    dispatch_state: 'queued',
    smart_dispatch_state: 'idle',
    smart_dispatch_last_error: null,
    payment_status: 'authorized',
    stripe_payment_intent_id: `pi_harness_${id.slice(-2)}`,
    service_type: 'quick',
    dog_count: 1,
    dog_name: 'Lab Dog',
    duration_minutes: 20,
    price: 40,
    user_lat: 32.08,
    user_lng: 34.78,
    ...overrides,
  }
}

const todayLocal = new Date().toISOString().slice(0, 10)

function fixtures() {
  return {
    users: { [TOKEN_A]: CLIENT_A, [TOKEN_B]: CLIENT_B },
    tables: {
      walk_requests: [
        walkRequest(R_OPEN),
        walkRequest(R_ACTIVE, { dispatch_state: 'dispatched', smart_dispatch_state: 'dispatching' }),
        walkRequest(R_UNPAID, { payment_status: 'unpaid', stripe_payment_intent_id: null }),
        walkRequest(R_SCHED_LATER, { booking_timing: 'scheduled', scheduled_for: inMinutes(180) }),
        walkRequest(R_SCHED_DUE, { booking_timing: 'scheduled', scheduled_for: inMinutes(5) }),
      ],
      recurring_bookings: [
        {
          id: SERIES_A,
          client_id: CLIENT_A,
          provider_id: null,
          service_type: 'quick',
          dog_name: 'Lab Dog',
          dog_count: 1,
          location: 'Lab Street 1',
          address: 'Lab Street 1',
          notes: null,
          duration_minutes: 20,
          price_per_visit: 40,
          repeat_type: 'weekly',
          repeat_days: [0, 1, 2, 3, 4, 5, 6],
          repeat_starts_on: todayLocal,
          repeat_ends_on: null,
          start_time: '23:59',
          recurring_status: 'active',
        },
      ],
      profiles: [
        { id: CLIENT_A, role: 'client', stripe_customer_id: 'cus_harness_a' },
        { id: CLIENT_B, role: 'client', stripe_customer_id: 'cus_harness_b' },
      ],
      dispatch_attempts: [
        { id: '40000000-0000-4000-8000-000000000001', request_id: R_ACTIVE, status: 'pending', expires_at: inMinutes(-1) },
      ],
    } as Record<string, Row[]>,
    rpcResults: { advance_dispatch_request: [{ ok: true, message: 'advanced', attempt_id: null, attempt_no: 2 }] },
  }
}

const startDispatch = await loadEdgeFunction('start-dispatch')
const advanceDispatch = await loadEdgeFunction('advance-dispatch')
const runScheduledDispatch = await loadEdgeFunction('run-scheduled-dispatch')
const generateRecurring = await loadEdgeFunction('generate-recurring-bookings')

// Silence handler logging; restore afterwards.
const originalConsole = { log: console.log, warn: console.warn, error: console.error }
console.log = () => {}
console.warn = () => {}
console.error = () => {}
after(() => Object.assign(console, originalConsole))

beforeEach(() => resetHarness(fixtures()))

function assertNoSideEffects(label: string, opts: { allowReads?: boolean } = {}) {
  assert.deepEqual(recorded.mutations(), [], `${label}: no database writes or RPCs`)
  assert.deepEqual(recorded.stripe(), [], `${label}: no Stripe calls`)
  assert.deepEqual(recorded.functionCalls(), [], `${label}: no downstream function calls`)
  assert.deepEqual(recorded.external(), [], `${label}: no external network`)
  if (!opts.allowReads) assert.deepEqual(recorded.dataReads(), [], `${label}: no data reads`)
}

const rpcCalls = (name: string) => recorded.mutations().filter((c) => c.path === `/rest/v1/rpc/${name}`)
const allTraffic = () => JSON.stringify(recorded.calls())

// ---------------------------------------------------------------------------
// Unauthenticated / forged callers: every function, no side effects
// ---------------------------------------------------------------------------

const FUNCTIONS = [
  ['start-dispatch', () => startDispatch, { requestId: R_OPEN, rankedCandidates: [{ walkerId: INJECTED_WALKER, score: 99 }], resetExisting: true }],
  ['advance-dispatch', () => advanceDispatch, { requestId: R_ACTIVE }],
  ['run-scheduled-dispatch', () => runScheduledDispatch, {}],
  ['generate-recurring-bookings', () => generateRecurring, { recurring_booking_id: SERIES_A }],
] as const

const BAD_CALLERS: Array<[string, { token?: string | null; rawAuthorization?: string }]> = [
  ['missing Authorization', {}],
  ['empty Bearer', { rawAuthorization: 'Bearer ' }],
  ['non-Bearer scheme', { rawAuthorization: `Basic ${TOKEN_A}` }],
  ['anon key as Bearer', { token: ANON_KEY }],
  ['opaque garbage token', { token: 'not-a-jwt' }],
  ['forged user JWT (Auth rejects)', { token: FORGED_USER_TOKEN }],
  ['forged service_role JWT (Auth rejects)', { token: FORGED_SERVICE_ROLE_JWT }],
]

for (const [name, handler, body] of FUNCTIONS) {
  describe(`${name}: unauthenticated callers are rejected before any work`, () => {
    for (const [label, auth] of BAD_CALLERS) {
      test(label, async () => {
        const res = await invoke(handler(), { ...auth, body })
        assert.equal(res.status, 401, JSON.stringify(res.body))
        assert.equal(res.body.ok, false)
        assertNoSideEffects(`${name} ${label}`)
      })
    }
  })
}

test('forged service_role JWT is checked with Supabase Auth, never trusted from claims', async () => {
  await invoke(runScheduledDispatch, { token: FORGED_SERVICE_ROLE_JWT })
  const probes = recorded.calls().filter((c) => c.path.startsWith('/auth/v1/admin/'))
  assert.equal(probes.length, 1)
  assert.equal(probes[0].method, 'GET')
  assert.match(probes[0].path, /\/admin\/users\/0{8}-0{4}-0{4}-0{4}-0{12}$/, 'probe reads no real user')
})

// ---------------------------------------------------------------------------
// start-dispatch
// ---------------------------------------------------------------------------

describe('start-dispatch: user callers', () => {
  test('cross-client booking access is denied as not found, without writes', async () => {
    const res = await invoke(startDispatch, { token: TOKEN_B, body: { requestId: R_OPEN, resetExisting: true } })
    assert.equal(res.status, 404)
    assertNoSideEffects('cross-client', { allowReads: true })
  })

  test('unknown request id is denied without writes', async () => {
    const res = await invoke(startDispatch, { token: TOKEN_A, body: { requestId: R_UNKNOWN } })
    assert.equal(res.status, 404)
    assertNoSideEffects('unknown id', { allowReads: true })
  })

  test('own unpaid booking: 409 and the booking is NOT cancelled for user callers', async () => {
    const res = await invoke(startDispatch, { token: TOKEN_A, body: { requestId: R_UNPAID } })
    assert.equal(res.status, 409)
    assert.equal(res.body.error, 'payment authorization required before dispatch')
    assertNoSideEffects('unpaid', { allowReads: true })
  })

  test('own scheduled booking before its dispatch window: 409 without writes', async () => {
    const res = await invoke(startDispatch, { token: TOKEN_A, body: { requestId: R_SCHED_LATER } })
    assert.equal(res.status, 409)
    assert.equal(res.body.error, 'scheduled dispatch window not started')
    assertNoSideEffects('scheduled early', { allowReads: true })
  })

  test('resetExisting + rankedCandidates cannot reset an active dispatch (idempotent 200, no writes)', async () => {
    const res = await invoke(startDispatch, {
      token: TOKEN_A,
      body: { requestId: R_ACTIVE, rankedCandidates: [{ walkerId: INJECTED_WALKER, score: 99 }], resetExisting: true, timeoutSeconds: 60 },
    })
    assert.equal(res.status, 200)
    assert.equal(res.body.ok, true)
    assert.equal(res.body.alreadyActive, true)
    assertNoSideEffects('active reset attempt', { allowReads: true })
    assert.ok(!allTraffic().includes(INJECTED_WALKER), 'injected walker never reaches the database')
  })

  test('caller-supplied rankedCandidates are ignored: server-side ranking decides', async () => {
    const res = await invoke(startDispatch, {
      token: TOKEN_A,
      body: { requestId: R_OPEN, rankedCandidates: [{ walkerId: INJECTED_WALKER, score: 99 }], resetExisting: true },
    })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.ok(!allTraffic().includes(INJECTED_WALKER), 'injected walker is never queried, offered or inserted')
    assert.ok(recorded.dataReads().some((c) => c.path === '/rest/v1/profiles'), 'server-side ranking loaded providers')
    // Fixture has no eligible providers, so the legitimate outcome is "exhausted" on this request only.
    assert.equal(res.body.exhausted, true)
    for (const m of recorded.mutations().filter((c) => c.path === '/rest/v1/walk_requests')) {
      assert.equal(m.method, 'PATCH')
      assert.match(m.search, new RegExp(`id=eq\\.${R_OPEN}`))
    }
    assert.deepEqual(recorded.stripe(), [])
  })

  test('installed-client payload (pre-June client, server already dispatching) gets ok:true', async () => {
    // Old clients call start-dispatch right after payment with client ranking and
    // resetExisting:true; create-payment-intent has already started dispatch.
    const res = await invoke(startDispatch, {
      token: TOKEN_A,
      body: { requestId: R_ACTIVE, rankedCandidates: [{ walkerId: INJECTED_WALKER, score: 1, meta: {} }], timeoutSeconds: 12, resetExisting: true },
    })
    assert.equal(res.status, 200)
    assert.equal(res.body.ok, true, 'old clients throw on ok:false')
    assertNoSideEffects('installed client', { allowReads: true })
  })

  test('legitimate scheduled booking inside its window proceeds for its owner', async () => {
    const res = await invoke(startDispatch, { token: TOKEN_A, body: { requestId: R_SCHED_DUE } })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.equal(res.body.ok, true)
  })
})

describe('start-dispatch: internal callers keep existing behavior', () => {
  test('runtime service key (create-payment-intent / review-provider-issue / run-scheduled-dispatch) is accepted', async () => {
    const res = await invoke(startDispatch, {
      token: RUNTIME_SERVICE_KEY,
      body: { requestId: R_OPEN, rankedCandidates: [], shouldRankServerSide: true, resetExisting: true },
    })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.equal(res.body.ok, true)
  })

  test('verified cron service_role JWT may supply rankedCandidates (they are used)', async () => {
    const res = await invoke(startDispatch, {
      token: CRON_SERVICE_ROLE_JWT,
      body: { requestId: R_OPEN, rankedCandidates: [{ walkerId: INJECTED_WALKER, score: 5 }], resetExisting: true },
    })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.ok(allTraffic().includes(INJECTED_WALKER), 'internal candidates are honored')
  })

  test('internal caller on unpaid booking still cancels it (existing behavior preserved)', async () => {
    const res = await invoke(startDispatch, { token: RUNTIME_SERVICE_KEY, body: { requestId: R_UNPAID, rankedCandidates: [{ walkerId: INJECTED_WALKER, score: 1 }] } })
    assert.equal(res.status, 409)
    const cancel = recorded.mutations().find((c) => c.path === '/rest/v1/walk_requests')
    assert.ok(cancel, 'cancel update issued')
    assert.equal((cancel.body as Row).status, 'cancelled')
  })
})

// ---------------------------------------------------------------------------
// advance-dispatch
// ---------------------------------------------------------------------------

describe('advance-dispatch', () => {
  test('user batch mode (no requestId) is forbidden without any work', async () => {
    const res = await invoke(advanceDispatch, { token: TOKEN_A, body: { limit: 200 } })
    assert.equal(res.status, 403)
    assertNoSideEffects('user batch')
  })

  test('cross-client request is denied as not found, no RPC', async () => {
    const res = await invoke(advanceDispatch, { token: TOKEN_B, body: { requestId: R_ACTIVE } })
    assert.equal(res.status, 404)
    assertNoSideEffects('cross-client advance', { allowReads: true })
  })

  test('owner (SearchingTimer auto-advance) advances own request with the default timeout', async () => {
    const res = await invoke(advanceDispatch, { token: TOKEN_A, body: { requestId: R_ACTIVE, timeoutSeconds: 60 } })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.equal(res.body.mode, 'single')
    const calls = rpcCalls('advance_dispatch_request')
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0].body, { p_request_id: R_ACTIVE, p_timeout_seconds: 20 })
  })

  test('internal background recovery (batch) still advances expired attempts', async () => {
    const res = await invoke(advanceDispatch, { token: RUNTIME_SERVICE_KEY, body: { timeoutSeconds: 30, limit: 10 } })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.equal(res.body.mode, 'batch')
    const calls = rpcCalls('advance_dispatch_request')
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0].body, { p_request_id: R_ACTIVE, p_timeout_seconds: 30 })
  })
})

// ---------------------------------------------------------------------------
// run-scheduled-dispatch
// ---------------------------------------------------------------------------

describe('run-scheduled-dispatch', () => {
  test('signed-in user cannot execute the internal job', async () => {
    const res = await invoke(runScheduledDispatch, { token: TOKEN_A })
    assert.equal(res.status, 403)
    assertNoSideEffects('user runs cron job')
  })

  test('production cron contract (legacy service_role JWT verified by Auth) runs the scheduler', async () => {
    const res = await invoke(runScheduledDispatch, { token: CRON_SERVICE_ROLE_JWT })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.equal(res.body.ok, true)
    assert.ok(recorded.dataReads().some((c) => c.path === '/rest/v1/walk_requests'), 'scanned scheduled jobs')
    assert.deepEqual(recorded.external(), [])
  })

  test('runtime service key is accepted', async () => {
    const res = await invoke(runScheduledDispatch, { token: RUNTIME_SERVICE_KEY })
    assert.equal(res.status, 200, JSON.stringify(res.body))
  })
})

// ---------------------------------------------------------------------------
// generate-recurring-bookings
// ---------------------------------------------------------------------------

describe('generate-recurring-bookings', () => {
  test('user batch generation (no recurring_booking_id) is forbidden before DB/Stripe', async () => {
    const res = await invoke(generateRecurring, { token: TOKEN_A, body: {} })
    assert.equal(res.status, 403)
    assertNoSideEffects('user batch generation')
  })

  test("another client's series cannot be generated (404, no Stripe, no inserts)", async () => {
    const res = await invoke(generateRecurring, { token: TOKEN_B, body: { recurring_booking_id: SERIES_A } })
    assert.equal(res.status, 404)
    assertNoSideEffects('cross-client series', { allowReads: true })
    const seriesQuery = recorded.dataReads().find((c) => c.path === '/rest/v1/recurring_bookings')
    assert.ok(seriesQuery)
    assert.match(seriesQuery.search, new RegExp(`client_id=eq\\.${CLIENT_B}`), 'query is scoped to the caller')
  })

  test('owner materializes own series (ClientDashboard immediate generation)', async () => {
    const res = await invoke(generateRecurring, { token: TOKEN_A, body: { recurring_booking_id: SERIES_A } })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.equal(res.body.ok, true)
    const created = Number(res.body.created)
    assert.ok(created >= 6, `expected a week of occurrences, got ${created}`)
    const inserts = recorded.mutations().filter((c) => c.path === '/rest/v1/walk_requests' && c.method === 'POST')
    assert.equal(inserts.length, created)
    for (const insert of inserts) {
      assert.equal((insert.body as Row).client_id, CLIENT_A)
      assert.equal((insert.body as Row).recurring_booking_id, SERIES_A)
    }
    const intents = recorded.stripe().filter((c) => c.path === 'paymentIntents.create')
    assert.equal(intents.length, created)
    for (const intent of intents) assert.equal((intent.args[0] as Row).customer, 'cus_harness_a')
  })

  test('internal scheduled generation (cron contract) may run the batch', async () => {
    const res = await invoke(generateRecurring, { token: CRON_SERVICE_ROLE_JWT, body: {} })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    const seriesQuery = recorded.dataReads().find((c) => c.path === '/rest/v1/recurring_bookings')
    assert.ok(seriesQuery && !/client_id=/.test(seriesQuery.search), 'batch is not user-scoped')
  })
})

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe('edgeAuth fails closed on Auth failures', () => {
  const baseDeps = { supabaseUrl: 'http://auth-failure.invalid', anonKey: ANON_KEY, runtimeServiceKey: RUNTIME_SERVICE_KEY }
  const reqWith = (token: string) => new Request('http://edge.invalid/fn', { method: 'POST', headers: { Authorization: `Bearer ${token}` } })
  const respond = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch
  const cases: Array<[string, typeof fetch]> = [
    // Auth is too slow: it would eventually answer with SUCCESS (valid admin probe / valid user)
    // after 3s, so only the client-side timeout (50ms here) can make the caller anonymous.
    // The pending response is a referenced timer, like the open socket of a real hung request:
    // Node does not count AbortSignal.timeout's own timer as activity, and without a referenced
    // handle Node 22's test runner cancels the rest of the file instead of waiting.
    ['Auth hangs past the timeout', ((u: unknown, init?: RequestInit) => new Promise((resolve, reject) => {
      const late = String(u).includes('/auth/v1/admin/')
        ? new Response(JSON.stringify({ code: 404, error_code: 'user_not_found' }), { status: 404 })
        : new Response(JSON.stringify({ id: 'late-user', aud: 'authenticated', role: 'authenticated' }), { status: 200 })
      const socket = setTimeout(() => resolve(late), 3000)
      init?.signal?.addEventListener('abort', () => { clearTimeout(socket); reject(new DOMException('timed out', 'TimeoutError')) })
    })) as unknown as typeof fetch],
    ['network error', (async () => { throw new TypeError('fetch failed') }) as unknown as typeof fetch],
    ['Auth 500', respond(500, { msg: 'internal' })],
    ['Auth 503 HTML', (async () => new Response('<html>busy</html>', { status: 503 })) as unknown as typeof fetch],
    ['404 without user_not_found', respond(404, { msg: 'not found' })],
    ['probe answers 200 (unexpected)', respond(200, { id: 'x' })],
    ['probe answers 404 with non-JSON body', (async () => new Response('user_not_found', { status: 404 })) as unknown as typeof fetch],
  ]
  for (const [label, fetchImpl] of cases) {
    test(`service_role claim: ${label} -> anonymous`, { timeout: 5000 }, async () => {
      const caller = await resolveEdgeCaller(reqWith(CRON_SERVICE_ROLE_JWT), { ...baseDeps, fetch: fetchImpl, authTimeoutMs: 50 })
      assert.equal(caller.kind, 'anonymous')
    })
    if (label === 'probe answers 200 (unexpected)') continue // 200 + id is the legitimate /auth/v1/user success
    test(`user token: ${label} -> anonymous`, { timeout: 5000 }, async () => {
      const caller = await resolveEdgeCaller(reqWith(TOKEN_A), { ...baseDeps, fetch: fetchImpl, authTimeoutMs: 50 })
      assert.equal(caller.kind, 'anonymous')
    })
  }

  test('Auth requests refuse redirects and carry a timeout signal', async () => {
    const seen: RequestInit[] = []
    const capture = (async (_u: unknown, init?: RequestInit) => { seen.push(init ?? {}); return new Response('{}', { status: 401 }) }) as unknown as typeof fetch
    await resolveEdgeCaller(reqWith(CRON_SERVICE_ROLE_JWT), { ...baseDeps, fetch: capture })
    await resolveEdgeCaller(reqWith(TOKEN_A), { ...baseDeps, fetch: capture })
    assert.equal(seen.length, 2)
    for (const init of seen) {
      assert.equal(init.redirect, 'error')
      assert.ok(init.signal instanceof AbortSignal)
    }
  })
})

describe('edgeAuth helpers', () => {
  test('constantTimeEqual', () => {
    assert.equal(constantTimeEqual('abc', 'abc'), true)
    assert.equal(constantTimeEqual('abc', 'abd'), false)
    assert.equal(constantTimeEqual('abc', 'abcd'), false)
    assert.equal(constantTimeEqual('', 'a'), false)
  })

  test('unverifiedJwtRole only routes, tolerates garbage', () => {
    assert.equal(unverifiedJwtRole(CRON_SERVICE_ROLE_JWT), 'service_role')
    assert.equal(unverifiedJwtRole('a.b'), null)
    assert.equal(unverifiedJwtRole('a.%%%.c'), null)
  })

  test('evaluateUserStartDispatch denies non-owners even when everything else is valid', () => {
    const row = { client_id: CLIENT_A, status: 'open', payment_status: 'authorized', stripe_payment_intent_id: 'pi_x' }
    assert.deepEqual(evaluateUserStartDispatch(row, CLIENT_B, Date.now(), 15), { allowed: false, status: 404, error: 'walk_request not found' })
    assert.deepEqual(evaluateUserStartDispatch({ ...row, client_id: null }, CLIENT_A, Date.now(), 15).allowed, false)
    assert.deepEqual(evaluateUserStartDispatch(row, CLIENT_A, Date.now(), 15), { allowed: true })
  })
})

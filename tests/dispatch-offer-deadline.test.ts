import assert from 'node:assert/strict'
import test from 'node:test'
import {
  OFFER_WITHDRAWN_GRACE_MS,
  STALE_TIMEOUT_REPORT_MS,
  TIMEOUT_REPORT_MARGIN_MS,
  classifyOfferRemoval,
  computeOfferDeadline,
  isOfferExpired,
  parseServerTimestampMs,
  remainingOfferSeconds,
  shouldReportOfferTimeout,
} from '../src/lib/dispatchOfferDeadline.ts'
import {
  createServerClockFetch,
  estimatedServerNowMs,
  getServerClockBounds,
  parseHttpDateMs,
  recordServerDateSample,
  resetServerClockForTests,
} from '../src/lib/serverClock.ts'

const T = Date.UTC(2026, 11, 17, 8, 42, 54, 675)
const iso = (ms: number) => new Date(ms).toISOString().replace('Z', '+00:00')
const httpDate = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toUTCString()

test('parses PostgREST timestamptz explicitly, with any offset form', () => {
  assert.equal(parseServerTimestampMs('2026-12-17T08:42:54.675+00:00'), T)
  assert.equal(parseServerTimestampMs('2026-12-17T08:42:54.675Z'), T)
  assert.equal(parseServerTimestampMs('2026-12-17T11:42:54.675+03:00'), T)
  assert.equal(parseServerTimestampMs('2026-12-17T11:42:54.675+0300'), T)
  assert.equal(parseServerTimestampMs('2026-12-17T03:42:54.675-05'), T)
  assert.equal(parseServerTimestampMs('2026-12-17 08:42:54.675123+00:00'), T, 'microseconds truncated, space separator')
  assert.equal(parseServerTimestampMs('2026-12-17T08:42:54+00:00'), T - 675)
})

test('rejects timestamps without an explicit offset (no implicit local-time parsing)', () => {
  for (const v of ['2026-12-17T08:42:54.675', '2026-12-17', 'garbage', '', null, undefined, 1734425000000]) {
    assert.equal(parseServerTimestampMs(v), null, String(v))
  }
})

test('ASAP offer, clocks agree: countdown ends exactly at expires_at, report just after it', () => {
  const d = computeOfferDeadline({ offered_at: iso(T), expires_at: iso(T + 20_000) }, T + 1_200)
  assert.equal(d.windowMs, 20_000)
  assert.equal(d.deadlineMs, T + 20_000)
  assert.equal(d.reportAtMs, T + 20_000 + TIMEOUT_REPORT_MARGIN_MS)
})

test('offer received with 1-4 s left: exactly the remaining time, never extended', () => {
  for (const left of [1_000, 2_500, 4_000]) {
    const seen = T + 20_000 - left
    const d = computeOfferDeadline({ offered_at: iso(T), expires_at: iso(T + 20_000) }, seen)
    assert.equal(d.deadlineMs, T + 20_000, `left ${left}`)
    assert.equal(remainingOfferSeconds(d, seen), Math.ceil(left / 1000))
  }
})

test('offer received after its server expiry (stale list / retained row): expired at once', () => {
  const seen = T + 21_000
  const d = computeOfferDeadline({ offered_at: iso(T), expires_at: iso(T + 20_000) }, seen)
  assert.equal(isOfferExpired(d, seen), true)
  assert.equal(remainingOfferSeconds(d, seen), 0)
})

test('scheduled first offer (server expiry 60 s): provider window 20 s from the offer', () => {
  const d = computeOfferDeadline({ offered_at: iso(T), expires_at: iso(T + 60_000) }, T + 2_000)
  assert.equal(d.windowMs, 20_000)
  assert.equal(d.deadlineMs, T + 20_000)
})

test('device clock ahead, no server clock: never extended (shown expired; server stays authoritative)', () => {
  const seen = T + 90_000 // device 90 s ahead, offer actually just created
  const d = computeOfferDeadline({ offered_at: iso(T), expires_at: iso(T + 20_000) }, seen)
  assert.equal(isOfferExpired(d, seen), true)
})

test('device clock ahead WITH server clock bounds: full, correct window', () => {
  const theta = -90_000 // server = device - 90 s
  const seen = T + 300 - theta
  const d = computeOfferDeadline({ offered_at: iso(T), expires_at: iso(T + 20_000) }, seen, 20, { loMs: theta - 400, hiMs: theta + 700 })
  assert.equal(d.deadlineMs + theta, T + 20_000 - 700, 'ends no later than expires_at (in server time)')
  // lo tightened by the offer itself (server time had reached offered_at when it was received)
  assert.equal(d.reportAtMs + theta, T + 20_000 + 300 + TIMEOUT_REPORT_MARGIN_MS, 'report after expires_at')
  assert.equal(remainingOfferSeconds(d, seen), 19, 'window minus offer age (0.3 s) and clock uncertainty (0.7 s)')
})

test('device clock behind, no server clock: offered_at proves the minimum offset', () => {
  const seen = T - 45_000 // device 45 s behind, offer seen as soon as created
  const d = computeOfferDeadline({ offered_at: iso(T), expires_at: iso(T + 20_000) }, seen)
  assert.equal(d.deadlineMs, seen + 20_000)
})

// Property: with bounds from a real HTTP Date sample, for any true skew, network delay, offer
// age and server window, the UI deadline is never after the server deadline and the report is
// never before it.
test('property: never actionable after the server deadline; report never before it', () => {
  let seed = 7
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31)
  for (let i = 0; i < 20_000; i++) {
    resetServerClockForTests()
    const theta = Math.round((rnd() - 0.5) * 600_000) // true offset, +/- 5 min
    const upMs = Math.round(rnd() * 800)
    const downMs = Math.round(rnd() * 800)
    const sent = 1_000_000 + Math.round(rnd() * 1_000_000)
    const serverAtResponse = sent + theta + upMs + Math.round(rnd() * 50)
    const received = serverAtResponse - theta + downMs
    recordServerDateSample(httpDate(serverAtResponse), sent, received)
    const clock = getServerClockBounds(received)
    assert.ok(clock && clock.loMs <= theta && theta < clock.hiMs, `bounds contain theta (${i})`)
    const windowServer = rnd() < 0.5 ? 20_000 : 60_000
    const offeredServer = serverAtResponse - Math.round(rnd() * windowServer * 1.1) // may already be expired
    const expiresServer = offeredServer + windowServer
    const d = computeOfferDeadline({ offered_at: iso(offeredServer), expires_at: iso(expiresServer) }, received, 20, clock)
    const serverDeadline = Math.min(expiresServer, offeredServer + 20_000)
    assert.ok(d.deadlineMs + theta <= serverDeadline, `UI deadline after server deadline (${i})`)
    assert.ok(d.reportAtMs + theta >= serverDeadline, `report before server deadline (${i})`)
    assert.ok(d.reportAtMs - d.deadlineMs <= 1_000 + upMs + downMs + 50 + TIMEOUT_REPORT_MARGIN_MS, `uncertainty bounded (${i})`)
  }
})

test('missing or inconsistent server timestamps fall back to the provider timeout from first sight', () => {
  for (const offer of [{}, { offered_at: iso(T) }, { offered_at: iso(T), expires_at: iso(T) }, { offered_at: 'x', expires_at: 'y' }]) {
    const d = computeOfferDeadline(offer, T)
    assert.deepEqual(d, { deadlineMs: T + 20_000, reportAtMs: T + 20_000 + TIMEOUT_REPORT_MARGIN_MS, windowMs: 20_000 })
  }
})

test('removal classification: early removal is a withdrawal, removal at the deadline is a timeout', () => {
  const deadline = T + 20_000
  assert.equal(classifyOfferRemoval(deadline, T + 5_000), 'withdrawn', 'cancelled / taken / reassigned')
  assert.equal(classifyOfferRemoval(deadline, deadline - OFFER_WITHDRAWN_GRACE_MS - 1), 'withdrawn')
  assert.equal(classifyOfferRemoval(deadline, deadline - OFFER_WITHDRAWN_GRACE_MS), 'timeout', 'server clock slightly ahead')
  assert.equal(classifyOfferRemoval(deadline, deadline + 3_000), 'timeout')
})

test('timeouts are reported only at/after the report time and not when stale', () => {
  const at = T + 20_000
  assert.equal(shouldReportOfferTimeout(at, at - 1), false)
  assert.equal(shouldReportOfferTimeout(at, at), true)
  assert.equal(shouldReportOfferTimeout(at, at + STALE_TIMEOUT_REPORT_MS), true)
  assert.equal(shouldReportOfferTimeout(at, at + STALE_TIMEOUT_REPORT_MS + 1), false)
})

test('remaining seconds are clamped to the offer window', () => {
  const d = { deadlineMs: T + 20_000, reportAtMs: T + 20_250, windowMs: 20_000 }
  assert.equal(remainingOfferSeconds(d, T), 20)
  assert.equal(remainingOfferSeconds(d, T - 10_000), 20)
  assert.equal(remainingOfferSeconds(d, T + 19_001), 1)
  assert.equal(remainingOfferSeconds(d, T + 20_000), 0)
  assert.equal(remainingOfferSeconds(d, T + 99_000), 0)
  assert.equal(remainingOfferSeconds(null, T), 20)
})

test('HTTP Date parsing is explicit (IMF-fixdate only)', () => {
  assert.equal(parseHttpDateMs('Thu, 17 Dec 2026 08:42:54 GMT'), T - 675)
  for (const v of ['2026-12-17T08:42:54Z', 'Thu, 17 Dec 2026 08:42:54', 'Thu, 17 Foo 2026 08:42:54 GMT', '', null, undefined]) {
    assert.equal(parseHttpDateMs(v), null, String(v))
  }
})

test('server clock: bounds intersect across samples, contradictions replace, slow samples ignored', () => {
  resetServerClockForTests()
  assert.equal(getServerClockBounds(T), null)
  assert.equal(estimatedServerNowMs(T), T, 'no estimate: device clock')
  recordServerDateSample('Thu, 17 Dec 2026 08:42:54 GMT', T - 1_000, T - 800) // D = T - 675
  assert.deepEqual(getServerClockBounds(T), { loMs: -675 - (-800), hiMs: -675 + 1_000 - -1_000 })
  recordServerDateSample('Thu, 17 Dec 2026 08:42:55 GMT', T - 100, T) // tighter
  const b = getServerClockBounds(T)!
  assert.deepEqual(b, { loMs: 325, hiMs: 1_325 })
  recordServerDateSample('Thu, 17 Dec 2026 08:43:55 GMT', T, T + 100) // device clock jumped
  assert.equal(getServerClockBounds(T + 100)!.loMs, 60_225)
  recordServerDateSample('Thu, 17 Dec 2026 09:00:00 GMT', T, T + 6_000) // RTT 6 s: ignored
  assert.equal(getServerClockBounds(T + 100)!.loMs, 60_225)
  assert.equal(getServerClockBounds(T + 100 + 16 * 60_000), null, 'expires after 15 min')
  resetServerClockForTests()
})

test('clock fetch wrapper: samples only the Supabase origin and passes everything through', async () => {
  resetServerClockForTests()
  const calls: unknown[] = []
  const base = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push([input, init])
    return new Response('ok', { headers: { date: new Date().toUTCString() } })
  }) as typeof fetch
  const wrapped = createServerClockFetch(base, 'https://example.supabase.test')
  const init = { method: 'POST', body: 'x' }
  const res = await wrapped('https://other.test/a', init)
  assert.equal(await res.text(), 'ok')
  assert.equal(getServerClockBounds(), null, 'other origin not sampled')
  await wrapped(new URL('https://example.supabase.test/rest/v1/x'))
  assert.ok(getServerClockBounds(), 'Supabase origin sampled')
  assert.deepEqual(calls[0], ['https://other.test/a', init], 'request passed through unchanged')
  resetServerClockForTests()
})

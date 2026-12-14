// APNs provider token cache (supabase/functions/_shared/apnsProviderToken.ts): reuse window,
// single-flight signing, failure handling and the renewal rules for APNs rejections.
// Pure unit tests: injected clocks and signer, no network.

import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  APNS_TOKEN_MAX_AGE_MS,
  APNS_TOKEN_MIN_RENEWAL_MS,
  APNS_TOKEN_REFRESH_AFTER_MS,
  createApnsProviderTokenCache,
  type ApnsProviderCredentials,
} from '../supabase/functions/_shared/apnsProviderToken.ts'

const MIN = 60 * 1000
const CREDS: ApnsProviderCredentials = { privateKeyPem: 'synthetic-key-a', keyId: 'KID-A', teamId: 'TEAM' }

function setup(opts: { refreshAfterMs?: number; sign?: (iat: number) => Promise<string> } = {}) {
  const clock = { mono: 5_000, wall: 1_800_000_000 } // wall in seconds
  const signed: number[] = []
  const refreshes: string[] = []
  let n = 0
  const cache = createApnsProviderTokenCache({
    sign: async (_c, iat) => {
      signed.push(iat)
      return opts.sign ? opts.sign(iat) : `token-${++n}`
    },
    monotonicNowMs: () => clock.mono,
    wallClockSeconds: () => Math.floor(clock.wall),
    refreshAfterMs: opts.refreshAfterMs,
    onRefresh: ({ reason }) => refreshes.push(reason),
  })
  const advance = (ms: number) => {
    clock.mono += ms
    clock.wall += ms / 1000
  }
  return { cache, clock, signed, refreshes, advance }
}

describe('APNs provider token cache', () => {
  test('constants follow Apple: refresh at 45 min, never within 20 min, never older than 55 min (< 60)', () => {
    assert.equal(APNS_TOKEN_REFRESH_AFTER_MS, 45 * MIN)
    assert.equal(APNS_TOKEN_MIN_RENEWAL_MS, 20 * MIN)
    assert.equal(APNS_TOKEN_MAX_AGE_MS, 55 * MIN)
  })

  test('reuses one token for sequential requests inside the window, refreshes at 45 minutes', async () => {
    const { cache, signed, refreshes, advance } = setup()
    const first = await cache.get(CREDS)
    for (let i = 0; i < 5; i++) {
      advance(MIN)
      assert.equal((await cache.get(CREDS)).token, first.token)
    }
    advance(45 * MIN - 5 * MIN - 1)
    assert.equal((await cache.get(CREDS)).token, first.token, 'still reused just before 45 min')
    advance(1)
    const second = await cache.get(CREDS)
    assert.notEqual(second.token, first.token)
    assert.equal(second.generation, 2)
    assert.equal(second.ageSeconds, 0)
    assert.equal(signed.length, 2)
    assert.deepEqual(refreshes, ['cold_start', 'age'])
    assert.equal(signed[1] - signed[0], 45 * 60, 'iat advances with the wall clock')
  })

  test('single flight: concurrent cold-start callers share one signing operation', async () => {
    let release!: (v: string) => void
    const gate = new Promise<string>((r) => { release = r })
    const { cache, signed } = setup({ sign: () => gate })
    const pending = Array.from({ length: 10 }, () => cache.get(CREDS))
    await new Promise((r) => setImmediate(r))
    assert.equal(signed.length, 1)
    release('token-shared')
    const results = await Promise.all(pending)
    assert.ok(results.every((r) => r.token === 'token-shared' && r.generation === 1))
    assert.equal(signed.length, 1)
  })

  test('single flight also applies to the 45-minute refresh', async () => {
    const { cache, signed, advance } = setup()
    await cache.get(CREDS)
    advance(45 * MIN)
    const results = await Promise.all(Array.from({ length: 6 }, () => cache.get(CREDS)))
    assert.equal(new Set(results.map((r) => r.token)).size, 1)
    assert.equal(signed.length, 2)
  })

  test('a failed signing is not cached; the next request retries', async () => {
    let fail = true
    const { cache, signed } = setup({ sign: async () => { if (fail) throw new Error('sign failed'); return 'token-ok' } })
    await assert.rejects(cache.get(CREDS), /sign failed/)
    fail = false
    assert.equal((await cache.get(CREDS)).token, 'token-ok')
    assert.equal(signed.length, 2)
  })

  test('refresh failure keeps serving the previous token only while it is younger than 55 minutes', async () => {
    let fail = false
    const { cache, advance } = setup({ sign: async (iat) => { if (fail) throw new Error('sign failed'); return `token-${iat}` } })
    const first = await cache.get(CREDS)
    fail = true
    advance(45 * MIN)
    assert.equal((await cache.get(CREDS)).token, first.token, 'falls back at 45 min')
    advance(10 * MIN - 1)
    assert.equal((await cache.get(CREDS)).token, first.token, 'falls back just under 55 min')
    advance(1)
    await assert.rejects(cache.get(CREDS), /sign failed/, 'never serves a token 55+ minutes old')
  })

  test('refresh interval is clamped to [20, 55] minutes', async () => {
    const short = setup({ refreshAfterMs: 1000 })
    const a = await short.cache.get(CREDS)
    short.advance(20 * MIN - 1)
    assert.equal((await short.cache.get(CREDS)).token, a.token)
    short.advance(1)
    assert.notEqual((await short.cache.get(CREDS)).token, a.token)

    const long = setup({ refreshAfterMs: 120 * MIN })
    const b = await long.cache.get(CREDS)
    long.advance(55 * MIN)
    assert.notEqual((await long.cache.get(CREDS)).token, b.token)
  })

  test('changed credentials (key rotation) sign a new token', async () => {
    const { cache, refreshes } = setup()
    const a = await cache.get(CREDS)
    const b = await cache.get({ ...CREDS, keyId: 'KID-B', privateKeyPem: 'synthetic-key-b' })
    assert.notEqual(a.token, b.token)
    assert.deepEqual(refreshes, ['cold_start', 'credentials_changed'])
  })

  test('token age uses the monotonic clock: a wall-clock jump does not extend or shorten its life', async () => {
    const { cache, clock } = setup()
    const a = await cache.get(CREDS)
    clock.wall -= 3 * 3600 // wall clock jumps back 3 h
    clock.mono += 44 * MIN
    assert.equal((await cache.get(CREDS)).token, a.token)
    clock.wall += 10 * 3600 // and forward 10 h
    assert.equal((await cache.get(CREDS)).token, a.token)
    clock.mono += MIN
    assert.notEqual((await cache.get(CREDS)).token, a.token)
  })

  test('429 TooManyProviderTokenUpdates and InvalidProviderToken never trigger a renewal', async () => {
    const { cache, advance, signed } = setup()
    const a = await cache.get(CREDS)
    advance(30 * MIN)
    assert.equal(cache.reportRejection(a.token, 429, 'TooManyProviderTokenUpdates'), false)
    assert.equal(cache.reportRejection(a.token, 403, 'InvalidProviderToken'), false)
    assert.equal(cache.reportRejection(a.token, 400, 'BadDeviceToken'), false)
    assert.equal((await cache.get(CREDS)).token, a.token)
    assert.equal(signed.length, 1)
  })

  test('ExpiredProviderToken renews only when the token is at least 20 minutes old and still current', async () => {
    const { cache, advance, refreshes } = setup()
    const a = await cache.get(CREDS)
    advance(20 * MIN - 1)
    assert.equal(cache.reportRejection(a.token, 403, 'ExpiredProviderToken'), false, 'too young: no renewal')
    assert.equal((await cache.get(CREDS)).token, a.token)
    advance(1)
    assert.equal(cache.reportRejection('some-older-token', 403, 'ExpiredProviderToken'), false, 'stale report ignored')
    assert.equal(cache.reportRejection(a.token, 403, 'ExpiredProviderToken'), true)
    const b = await cache.get(CREDS)
    assert.notEqual(b.token, a.token)
    assert.deepEqual(refreshes, ['cold_start', 'expired_report'])
    assert.equal(cache.reportRejection(b.token, 403, 'ExpiredProviderToken'), false, 'the new token is not renewed again immediately')
  })

  test('separate cache instances (runtime isolates) do not share tokens', async () => {
    const isolateA = setup()
    const isolateB = setup()
    const a = await isolateA.cache.get(CREDS)
    const b = await isolateB.cache.get(CREDS)
    assert.equal(a.generation, 1)
    assert.equal(b.generation, 1)
    assert.equal(isolateA.signed.length + isolateB.signed.length, 2, 'each cold isolate signs once')
  })
})

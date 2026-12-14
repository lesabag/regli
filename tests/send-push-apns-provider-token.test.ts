// send-push-notification: APNs provider token reuse, end to end through the real handler
// (supabase/functions/send-push-notification/index.ts) under tests/helpers/edge-harness.ts.
//
// APNs is an in-process simulator (no network): it verifies the ES256 provider JWT with the
// synthetic public key, rejects tokens older than one hour (403 ExpiredProviderToken) and,
// like Apple, answers 429 TooManyProviderTokenUpdates when a connection sees a new token
// within 20 minutes of the previous one. Every credential and device token is synthetic.

import assert from 'node:assert/strict'
import { format } from 'node:util'
import { after, before, beforeEach, describe, mock, test } from 'node:test'
import {
  RUNTIME_SERVICE_KEY,
  fakeJwt,
  invoke,
  loadEdgeFunction,
  recorded,
  resetHarness,
  setExternalHandler,
  setHarnessEnv,
  type ExternalRequest,
} from './helpers/edge-harness.ts'

const CLIENT = '00000000-0000-4000-8000-0000000000c1'
const WALKER = '00000000-0000-4000-8000-0000000000a1'
const JOB = '00000000-0000-4000-8000-00000000a0b1'
const CLIENT_JWT = fakeJwt({ sub: CLIENT, role: 'authenticated' }, 'client')
const WALKER_JWT = fakeJwt({ sub: WALKER, role: 'authenticated' }, 'walker')
const CLIENT_DEVICE = 'C1'.repeat(32) // production (TestFlight-style) device token
const WALKER_DEVICE = 'a1'.repeat(32) // sandbox device token
const LEGACY_DEVICE = 'b2'.repeat(32) // row without environment -> APNS_ENVIRONMENT fallback
const BAD_DEVICE = 'dd'.repeat(32)
const GONE_DEVICE = 'ee'.repeat(32)
const MIN = 60 * 1000
const HOSTS = { production: 'api.push.apple.com', sandbox: 'api.sandbox.push.apple.com' }

// ---------------------------------------------------------------------------
// Controllable clocks (monotonic for token age, wall clock for iat and the simulator)
// ---------------------------------------------------------------------------
const clock = { mono: 10_000, wall: Date.UTC(2026, 11, 14, 13, 0, 0) }
const advance = (ms: number) => { clock.mono += ms; clock.wall += ms }

// ---------------------------------------------------------------------------
// Captured logs (checked for secrets at the end)
// ---------------------------------------------------------------------------
const logs: string[] = []

// ---------------------------------------------------------------------------
// APNs simulator
// ---------------------------------------------------------------------------
type ApnsCall = { host: string; device: string; jwt: string; headers: Headers; body: Record<string, any>; status: number; reason: string | null }
let publicKey: CryptoKey
let pem = ''
const apns = {
  calls: [] as ApnsCall[],
  // One connection per host, as one warm isolate keeps one HTTP/2 connection per APNs host.
  connections: new Map<string, { jwt: string; since: number }>(),
  forced: [] as Array<{ status: number; reason: string }>,
  deviceErrors: new Map<string, { status: number; reason: string }>([
    [BAD_DEVICE, { status: 400, reason: 'BadDeviceToken' }],
    [GONE_DEVICE, { status: 410, reason: 'Unregistered' }],
  ]),
  reset() { this.calls = []; this.connections = new Map(); this.forced = [] },
}

async function verifyJwt(jwt: string): Promise<{ ok: boolean; iat?: number; kid?: string; iss?: string }> {
  const [h, c, s] = jwt.split('.')
  if (!h || !c || !s) return { ok: false }
  const ok = await crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' }, publicKey, Buffer.from(s, 'base64url'), new TextEncoder().encode(`${h}.${c}`),
  )
  const header = JSON.parse(Buffer.from(h, 'base64url').toString())
  const claims = JSON.parse(Buffer.from(c, 'base64url').toString())
  return { ok: ok && header.alg === 'ES256', iat: claims.iat, kid: header.kid, iss: claims.iss }
}

async function apnsHandler(req: ExternalRequest): Promise<Response | null> {
  const host = req.url.hostname
  if (host !== HOSTS.production && host !== HOSTS.sandbox) return null
  const device = req.url.pathname.replace('/3/device/', '')
  const jwt = (req.headers.get('authorization') ?? '').replace(/^bearer /i, '')
  const respond = (status: number, reason: string | null) => {
    apns.calls.push({ host, device, jwt, headers: req.headers, body: req.body as Record<string, any>, status, reason })
    return new Response(reason ? JSON.stringify({ reason }) : null, { status, headers: { 'apns-id': `sim-${apns.calls.length}` } })
  }
  const claims = await verifyJwt(jwt)
  if (!claims.ok || claims.kid !== 'HARNESSKID' || claims.iss !== 'HARNESSTEAM') return respond(403, 'InvalidProviderToken')
  if (clock.wall / 1000 - (claims.iat ?? 0) > 3600) return respond(403, 'ExpiredProviderToken')
  const conn = apns.connections.get(host)
  if (conn && conn.jwt !== jwt) {
    if (clock.mono - conn.since < 20 * MIN) return respond(429, 'TooManyProviderTokenUpdates')
  }
  if (!conn || conn.jwt !== jwt) apns.connections.set(host, { jwt, since: clock.mono })
  const forced = apns.forced.shift()
  if (forced) return respond(forced.status, forced.reason)
  const deviceError = apns.deviceErrors.get(device)
  if (deviceError) return respond(deviceError.status, deviceError.reason)
  return respond(200, null)
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
type TokenRow = { token: string; user_id: string; platform: string; environment: string | null; install_source: string | null; enabled: boolean }
const tokenRow = (user_id: string, token: string, environment: string | null, enabled = true): TokenRow =>
  ({ token, user_id, platform: 'ios', environment, install_source: 'unknown', enabled })

function fixtures(tokens: TokenRow[] = [tokenRow(CLIENT, CLIENT_DEVICE, 'production'), tokenRow(WALKER, WALKER_DEVICE, 'sandbox')]) {
  resetHarness({
    tables: {
      push_tokens: tokens,
      profiles: [
        { id: CLIENT, role: 'client', language: 'en' },
        { id: WALKER, role: 'walker', language: 'en', is_online: true },
      ],
      notifications: [],
    },
    users: { [CLIENT_JWT]: CLIENT, [WALKER_JWT]: WALKER },
  })
  setExternalHandler(apnsHandler)
  apns.reset()
}

// The provider's browser sends client lifecycle pushes like useWalkerFlow.sendPushEvent.
const lifecycle = (type: string, targetUserId = CLIENT) => ({
  targetUserId,
  notificationType: type,
  relatedJobId: JOB,
  deepLink: `regli://jobs/${JOB}`,
  data: { dedupId: `${JOB}:${type}`, appLanguage: 'en' },
})
const CLIENT_LIFECYCLE = ['provider_on_the_way', 'provider_arrived', 'service_started', 'service_completed', 'five_star_rating']

let isolateCounter = 0
const coldIsolate = () => loadEdgeFunction('send-push-notification', { isolate: `iso-${++isolateCounter}` })
const issuedLogs = () => logs.filter((l) => l.includes('[Push] APNS provider token issued'))

before(async () => {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
  publicKey = pair.publicKey
  const pkcs8 = Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64')
  // Stored like a dashboard secret: literal "\n" sequences, which the function normalises.
  pem = `-----BEGIN PRIVATE KEY-----\\n${pkcs8.match(/.{1,64}/g)!.join('\\n')}\\n-----END PRIVATE KEY-----`
  setHarnessEnv({
    APNS_PRIVATE_KEY: pem,
    APNS_KEY_ID: 'HARNESSKID',
    APNS_TEAM_ID: 'HARNESSTEAM',
    APNS_BUNDLE_ID: 'com.regli.app',
    APNS_ENVIRONMENT: 'sandbox',
  })
  mock.method(performance, 'now', () => clock.mono)
  mock.method(Date, 'now', () => clock.wall)
  for (const level of ['log', 'info', 'warn', 'error'] as const) {
    mock.method(console, level, (...args: unknown[]) => { logs.push(format(...args)) })
  }
})

after(() => {
  mock.restoreAll()
  setExternalHandler(null)
})

beforeEach(() => fixtures())

describe('send-push-notification APNs provider token reuse', () => {
  test('five rapid client lifecycle pushes reuse one provider token and are all accepted', async () => {
    const handler = await coldIsolate()
    for (const type of CLIENT_LIFECYCLE) {
      const res = await invoke(handler, { token: WALKER_JWT, body: lifecycle(type) })
      assert.equal(res.status, 200, type)
      assert.equal(res.body.sent, 1, `${type} delivered`)
      advance(3000)
    }
    assert.equal(apns.calls.length, 5)
    assert.deepEqual(apns.calls.map((c) => c.status), [200, 200, 200, 200, 200])
    assert.equal(new Set(apns.calls.map((c) => c.jwt)).size, 1, 'one provider token for all five')
    assert.deepEqual(apns.calls.map((c) => c.body.data.type), CLIENT_LIFECYCLE)
    assert.ok(apns.calls.every((c) => c.host === HOSTS.production && c.device === CLIENT_DEVICE))
  })

  test('concurrent requests on a cold isolate sign exactly one provider token', async () => {
    const handler = await coldIsolate()
    const before = issuedLogs().length
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => invoke(handler, { token: WALKER_JWT, body: lifecycle(CLIENT_LIFECYCLE[i % 5]) })),
    )
    assert.ok(results.every((r) => r.status === 200 && r.body.sent === 1))
    assert.equal(apns.calls.length, 8)
    assert.equal(new Set(apns.calls.map((c) => c.jwt)).size, 1)
    assert.equal(issuedLogs().length - before, 1, 'single flight: one signing')
  })

  test('the token is reused within 45 minutes and refreshed safely after that', async () => {
    const handler = await coldIsolate()
    await invoke(handler, { token: WALKER_JWT, body: lifecycle('provider_on_the_way') })
    advance(45 * MIN - 1)
    await invoke(handler, { token: WALKER_JWT, body: lifecycle('provider_arrived') })
    assert.equal(apns.calls[1].jwt, apns.calls[0].jwt)
    advance(1)
    await invoke(handler, { token: WALKER_JWT, body: lifecycle('service_started') })
    assert.notEqual(apns.calls[2].jwt, apns.calls[0].jwt, 'refreshed at 45 minutes')
    assert.deepEqual(apns.calls.map((c) => c.status), [200, 200, 200], 'APNs accepts the renewal (> 20 min)')
    assert.match(issuedLogs().at(-1)!, /generation: 2.*reason: 'age'/s)
    // Under Apple's one-hour limit even when idle for a long time: a 2-hour gap simply renews.
    advance(120 * MIN)
    const res = await invoke(handler, { token: WALKER_JWT, body: lifecycle('service_completed') })
    assert.equal(res.body.sent, 1)
    assert.equal(apns.calls[3].status, 200)
  })

  test('APNs 429 TooManyProviderTokenUpdates does not regenerate the token or delete the device', async () => {
    const handler = await coldIsolate()
    await invoke(handler, { token: WALKER_JWT, body: lifecycle('provider_on_the_way') })
    apns.forced.push({ status: 429, reason: 'TooManyProviderTokenUpdates' })
    const rejected = await invoke(handler, { token: WALKER_JWT, body: lifecycle('provider_arrived') })
    assert.equal(rejected.status, 200)
    assert.equal(rejected.body.sent, 0)
    const next = await invoke(handler, { token: WALKER_JWT, body: lifecycle('service_started') })
    assert.equal(next.body.sent, 1)
    assert.equal(new Set(apns.calls.map((c) => c.jwt)).size, 1, 'same token before and after the 429')
    assert.equal(recorded.mutations().filter((m) => m.method === 'DELETE').length, 0)
    assert.equal(apns.calls.length, 3, 'no automatic resend (no duplicate notification)')
  })

  test('ExpiredProviderToken: no renewal while the token is younger than 20 minutes, renewal after', async () => {
    const handler = await coldIsolate()
    await invoke(handler, { token: WALKER_JWT, body: lifecycle('provider_on_the_way') })
    advance(5 * MIN)
    apns.forced.push({ status: 403, reason: 'ExpiredProviderToken' })
    await invoke(handler, { token: WALKER_JWT, body: lifecycle('provider_arrived') })
    await invoke(handler, { token: WALKER_JWT, body: lifecycle('service_started') })
    assert.equal(apns.calls[2].jwt, apns.calls[0].jwt, 'young token kept (avoids 429)')
    advance(20 * MIN)
    apns.forced.push({ status: 403, reason: 'ExpiredProviderToken' })
    await invoke(handler, { token: WALKER_JWT, body: lifecycle('service_completed') })
    const renewed = await invoke(handler, { token: WALKER_JWT, body: lifecycle('five_star_rating') })
    assert.notEqual(apns.calls[4].jwt, apns.calls[0].jwt, 'renewed after an expiry report on a 25-minute-old token')
    assert.equal(renewed.body.sent, 1)
    assert.match(issuedLogs().at(-1)!, /reason: 'expired_report'/)
    assert.equal(recorded.mutations().filter((m) => m.method === 'DELETE').length, 0, 'provider-token errors never delete device tokens')
  })

  test('BadDeviceToken and Unregistered remove only the affected device token, per environment', async () => {
    fixtures([
      tokenRow(CLIENT, CLIENT_DEVICE, 'production'),
      tokenRow(CLIENT, BAD_DEVICE, 'production'),
      tokenRow(CLIENT, GONE_DEVICE, 'sandbox'),
    ])
    const handler = await coldIsolate()
    const res = await invoke(handler, { token: WALKER_JWT, body: lifecycle('provider_on_the_way') })
    assert.equal(res.body.sent, 1)
    assert.equal(res.body.staleRemoved, 2)
    const statuses = Object.fromEntries(apns.calls.map((c) => [c.device, `${c.status} ${c.reason ?? ''}`.trim()]))
    assert.deepEqual(statuses, { [CLIENT_DEVICE]: '200', [BAD_DEVICE]: '400 BadDeviceToken', [GONE_DEVICE]: '410 Unregistered' })
    const deletes = recorded.mutations().filter((m) => m.method === 'DELETE')
    assert.equal(deletes.length, 2)
    const searches = deletes.map((d) => decodeURIComponent(d.search)).sort()
    assert.match(searches[0], new RegExp(`environment=eq\\.production&token=in\\.\\(.*${BAD_DEVICE}`))
    assert.match(searches[1], new RegExp(`environment=eq\\.sandbox&token=in\\.\\(.*${GONE_DEVICE}`))
    assert.ok(!searches.join().includes(CLIENT_DEVICE), 'the valid token is kept')
    assert.equal(new Set(apns.calls.map((c) => c.jwt)).size, 1)
  })

  test('sandbox and production routing is unchanged and both hosts use the cached token', async () => {
    fixtures([
      tokenRow(CLIENT, CLIENT_DEVICE, 'production'),
      tokenRow(CLIENT, WALKER_DEVICE, 'sandbox'),
      tokenRow(CLIENT, LEGACY_DEVICE, null),
      tokenRow(CLIENT, 'ff'.repeat(32), 'production', false),
    ])
    const handler = await coldIsolate()
    const res = await invoke(handler, { token: WALKER_JWT, body: lifecycle('provider_arrived') })
    assert.equal(res.body.sent, 3)
    const byDevice = Object.fromEntries(apns.calls.map((c) => [c.device, c.host]))
    assert.deepEqual(byDevice, {
      [CLIENT_DEVICE]: HOSTS.production,
      [WALKER_DEVICE]: HOSTS.sandbox,
      [LEGACY_DEVICE]: HOSTS.sandbox, // APNS_ENVIRONMENT fallback
    })
    assert.equal(new Set(apns.calls.map((c) => c.jwt)).size, 1)
  })

  test('client and provider notifications keep their payload, topic, sound and bell behaviour', async () => {
    const handler = await coldIsolate()
    const toClient = await invoke(handler, { token: WALKER_JWT, body: lifecycle('provider_on_the_way') })
    const toProvider = await invoke(handler, { token: CLIENT_JWT, body: lifecycle('client_confirmation', WALKER) })
    assert.equal(toClient.body.sent, 1)
    assert.equal(toProvider.body.sent, 1)
    const [c, p] = apns.calls
    assert.equal(c.device, CLIENT_DEVICE)
    assert.equal(p.device, WALKER_DEVICE)
    assert.equal(p.host, HOSTS.sandbox)
    for (const call of apns.calls) {
      assert.equal(call.headers.get('apns-topic'), 'com.regli.app')
      assert.equal(call.headers.get('apns-push-type'), 'alert')
      assert.equal(call.headers.get('apns-priority'), '10')
      assert.ok(call.body.aps.alert.title && call.body.aps.alert.body)
      assert.equal(call.body.data.related_job_id, JOB)
      assert.equal(call.body.data.source, 'regli')
    }
    assert.equal(c.body.data.type, 'provider_on_the_way')
    assert.equal(p.body.data.type, 'client_confirmation')
    assert.equal(c.body.aps.sound, 'default')
    // Lifecycle pushes do not create bells (the app creates them); no duplicate bell.
    assert.equal(recorded.mutations().filter((m) => m.path === '/rest/v1/notifications').length, 0)
    // An explicit createInAppNotification still creates exactly one bell and one push.
    apns.reset()
    await invoke(handler, { token: WALKER_JWT, body: { ...lifecycle('provider_arrived'), createInAppNotification: true } })
    assert.equal(recorded.mutations().filter((m) => m.path === '/rest/v1/notifications').length, 1)
    assert.equal(apns.calls.length, 1)
  })

  test('authorization and recipient resolution are unchanged', async () => {
    const handler = await coldIsolate()
    const missing = await invoke(handler, { body: lifecycle('provider_arrived') })
    const forged = await invoke(handler, { token: fakeJwt({ sub: CLIENT, role: 'authenticated' }, 'forged'), body: lifecycle('provider_arrived') })
    assert.equal(missing.status, 401)
    assert.equal(forged.status, 401)
    assert.equal(apns.calls.length, 0, 'no APNs request and no token signing for rejected callers')
    const internal = await invoke(handler, { rawAuthorization: `Bearer ${RUNTIME_SERVICE_KEY}`, body: lifecycle('provider_arrived') })
    assert.equal(internal.status, 200)
    assert.equal(internal.body.sent, 1)
    // Recipient = targetUserId only: the walker's token is never used for a client push.
    assert.deepEqual(apns.calls.map((c) => c.device), [CLIENT_DEVICE])
    const tokenReads = recorded.dataReads().filter((r) => r.path === '/rest/v1/push_tokens')
    assert.ok(tokenReads.every((r) => r.search.includes(`user_id=eq.${CLIENT}`) && r.search.includes('enabled=eq.true')))
  })

  test('no device tokens: no APNs request and no signing', async () => {
    fixtures([])
    const handler = await coldIsolate()
    const before = issuedLogs().length
    const res = await invoke(handler, { token: WALKER_JWT, body: lifecycle('provider_arrived') })
    assert.equal(res.status, 200)
    assert.equal(res.body.sent, 0)
    assert.equal(apns.calls.length, 0)
    assert.equal(issuedLogs().length, before)
  })

  test('multi-isolate limitation: each cold isolate signs its own token, reused within that isolate', async () => {
    const isolateA = await coldIsolate()
    const isolateB = await coldIsolate()
    await invoke(isolateA, { token: WALKER_JWT, body: lifecycle('provider_on_the_way') })
    const a1 = apns.calls.at(-1)!.jwt
    apns.connections.clear() // isolate B opens its own connection
    await invoke(isolateB, { token: WALKER_JWT, body: lifecycle('provider_on_the_way') })
    const b1 = apns.calls.at(-1)!.jwt
    assert.notEqual(a1, b1, 'not shared across isolates (documented limitation)')
    apns.connections.clear()
    await invoke(isolateA, { token: WALKER_JWT, body: lifecycle('provider_arrived') })
    assert.equal(apns.calls.at(-1)!.jwt, a1, 'isolate A keeps its own token')
    apns.connections.clear()
    await invoke(isolateB, { token: WALKER_JWT, body: lifecycle('provider_arrived') })
    assert.equal(apns.calls.at(-1)!.jwt, b1, 'isolate B keeps its own token')
    assert.ok(apns.calls.every((c) => c.status === 200))
  })

  test('logs contain no provider JWT, private key material or full device token', () => {
    assert.ok(logs.length > 0)
    const keyBody = pem.replace(/-----[A-Z ]+-----|\\n/g, '')
    const all = logs.join('\n')
    assert.ok(!all.includes(keyBody.slice(0, 40)), 'private key')
    assert.ok(!/eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/.test(all), 'JWT')
    for (const device of [CLIENT_DEVICE, WALKER_DEVICE, LEGACY_DEVICE, BAD_DEVICE, GONE_DEVICE]) {
      assert.ok(!all.includes(device), 'full device token')
    }
    assert.ok(issuedLogs().every((l) => /generation: \d+/.test(l) && /reason: '/.test(l)))
  })
})

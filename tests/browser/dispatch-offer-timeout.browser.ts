// Browser-level regression test for provider incoming-offer timeouts, in headless Chrome with
// real timers and real page lifecycle (freeze / resume). Renders the real hooks through
// tests/browser/dispatch-offer-timeout/ (useDispatchOfferTimeouts + useOfferCountdown, as used
// by useWalkerFlow / WalkerDashboard) against an offer feed the test drives like the server.
//
//   npm run test:offer-timeout
//
// Needs a local Chrome/Chromium (CHROME_PATH overrides the lookup). Skipped when none is found.
// The bug it guards (C1b QA 2026-12-17): the ASAP offer expired on the server, dropped out of the
// provider's offer list (and the booking became unreadable), the visible 20 s countdown was torn
// down and the timeout was never reported, so the next provider was not offered the booking.
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { createServer, type ViteDevServer } from 'vite'

const fixtureConfig = path.join(import.meta.dirname, 'dispatch-offer-timeout', 'vite.config.ts')

function findChrome(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ]
  return candidates.find((candidate): candidate is string => !!candidate && existsSync(candidate)) ?? null
}

const chromePath = findChrome()
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo
      server.close(() => resolve(port))
    })
  })
}

class Page {
  private nextId = 0
  private pending = new Map<number, (message: { result?: unknown; error?: unknown }) => void>()
  private ws: WebSocket

  constructor(ws: WebSocket) {
    this.ws = ws
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data))
      if (message.id && this.pending.has(message.id)) {
        this.pending.get(message.id)!(message)
        this.pending.delete(message.id)
      }
    })
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<{ result?: unknown; error?: unknown }> {
    return new Promise((resolve) => {
      const id = ++this.nextId
      this.pending.set(id, resolve)
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async evaluate<T>(expression: string): Promise<T> {
    const response = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    const result = response.result as { result?: { value?: T }; exceptionDetails?: unknown } | undefined
    if (result?.exceptionDetails) throw new Error(`evaluate failed: ${JSON.stringify(result.exceptionDetails)}`)
    return result?.result?.value as T
  }
}

type Report = { requestId: string; attemptId: string; deadlineMs: number; reportedAtMs: number }

let vite: ViteDevServer | null = null
let chrome: ChildProcess | null = null
let profileDir: string | null = null
let page: Page | null = null
let pageTargetId: string | null = null
let browser: Page | null = null
let devtoolsPort = ''
let baseUrl = ''

before(async () => {
  if (!chromePath) return
  const port = await freePort()
  vite = await createServer({ configFile: fixtureConfig, server: { port, strictPort: true, host: '127.0.0.1' } })
  await vite.listen()
  baseUrl = `http://127.0.0.1:${port}/`

  profileDir = mkdtempSync(path.join(tmpdir(), 'regli-offer-timeout-'))
  chrome = spawn(
    chromePath,
    ['--headless=new', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', `--user-data-dir=${profileDir}`, 'about:blank'],
    { stdio: 'ignore' },
  )
  const portFile = path.join(profileDir, 'DevToolsActivePort')
  for (let i = 0; i < 100 && !existsSync(portFile); i++) await sleep(100)
  devtoolsPort = readFileSync(portFile, 'utf8').split('\n')[0]
  let wsUrl: string | undefined
  for (let i = 0; i < 50 && !wsUrl; i++) {
    try {
      wsUrl = ((await (await fetch(`http://127.0.0.1:${devtoolsPort}/json/version`)).json()) as { webSocketDebuggerUrl: string }).webSocketDebuggerUrl
    } catch {
      // DevTools endpoint not ready yet
    }
    if (!wsUrl) await sleep(100)
  }
  assert.ok(wsUrl, 'Chrome DevTools browser target not found')
  browser = await connect(wsUrl)
})

async function connect(wsUrl: string): Promise<Page> {
  const ws = new WebSocket(wsUrl)
  await new Promise((resolve) => ws.addEventListener('open', resolve, { once: true }))
  return new Page(ws)
}

after(async () => {
  chrome?.kill('SIGKILL')
  await vite?.close()
  if (profileDir) rmSync(profileDir, { recursive: true, force: true })
})

// Fresh tab (fresh hook state, fresh lifecycle: a CDP-frozen headless tab never runs timers
// again) per scenario.
async function open(): Promise<Page> {
  if (pageTargetId) await browser!.send('Target.closeTarget', { targetId: pageTargetId })
  const created = await browser!.send('Target.createTarget', { url: 'about:blank' })
  pageTargetId = (created.result as { targetId: string }).targetId
  page = await connect(`ws://127.0.0.1:${devtoolsPort}/devtools/page/${pageTargetId}`)
  const p = page
  await p.send('Page.enable')
  await p.send('Runtime.enable')
  await p.send('Page.navigate', { url: baseUrl })
  for (let i = 0; i < 150; i++) {
    await sleep(100)
    if (await p.evaluate<boolean>('!!(window.__offers && window.__offers.ready())')) return p
  }
  throw new Error('fixture did not become ready')
}

const js = (v: unknown) => JSON.stringify(v)
const setOffers = (p: Page, expr: string) => p.evaluate<void>(`window.__offers.setOffers(${expr})`)
const offer = (id: string, rid: string, offsetMs = 0, windowMs = 3000) => `window.__offers.offer(${js(id)}, ${js(rid)}, ${offsetMs}, ${windowMs})`
const reports = (p: Page) => p.evaluate<Report[]>('window.__offers.reports()')
// The test's "server": keeps re-sending the same offer every pollMs until expiry (as the 4 s
// provider poll / Realtime refetch would), then stops listing it.
async function serveUntilExpiry(p: Page, id: string, rid: string, windowMs: number, pollMs = 400) {
  const offerJson = await p.evaluate<unknown>(offer(id, rid, 0, windowMs))
  const end = Date.now() + windowMs
  while (Date.now() < end) {
    await setOffers(p, `[${js(offerJson)}]`)
    await sleep(pollMs)
  }
  await setOffers(p, '[]')
}

type Accept = { attemptId: string; outcome: string; serverLateMs: number }
const tapAccept = (p: Page) => p.evaluate<Accept | null>('window.__offers.tapAccept()')
const acceptDisabled = (p: Page) => p.evaluate<boolean | null>('window.__offers.acceptDisabled()')
const countdown = (p: Page) => p.evaluate<string>('window.__offers.countdown()')
const visibleOffers = (p: Page) => p.evaluate<string[]>('window.__offers.visibleOffers()')

test('ASAP: offer expires and leaves the list; timeout reported once with the remembered attempt id', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  const started = Date.now()
  await serveUntilExpiry(p, 'attempt-1', 'request-1', 3000)
  await sleep(800)
  const r = await reports(p)
  assert.equal(r.length, 1, JSON.stringify(r))
  assert.equal(r[0].attemptId, 'attempt-1')
  assert.equal(r[0].requestId, 'request-1')
  assert.ok(r[0].reportedAtMs - started >= 2900 && r[0].reportedAtMs - started <= 3800, `reported after ${r[0].reportedAtMs - started} ms`)
  assert.equal(await p.evaluate<boolean>("window.__offers.isTimeoutRemoval('request-1')"), true, 'not shown as "taken by someone else"')
  const samples = await p.evaluate<number[]>('window.__offers.countdownSamples()')
  assert.equal(samples[0], 3, `countdown starts at the server window: ${samples}`)
  assert.ok(samples.every((v, i) => i === 0 || v <= samples[i - 1]), `countdown never increases: ${samples}`)
  assert.ok(samples.includes(1), `countdown reaches the last second: ${samples}`)
})

test('server clock slightly ahead: offer dropped just before the device deadline is still a timeout', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  await serveUntilExpiry(p, 'attempt-2', 'request-2', 2500) // dropped while the device still shows ~0.5 s
  await sleep(1200)
  const r = await reports(p)
  assert.deepEqual(r.map((x) => x.attemptId), ['attempt-2'])
})

test('cancellation / taken by another provider before the deadline: never reported as a timeout', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  await setOffers(p, `[${offer('attempt-3', 'request-3', 0, 3000)}]`)
  await sleep(1000)
  await setOffers(p, '[]') // withdrawn at 1 s
  await sleep(3000)
  assert.deepEqual(await reports(p), [])
  assert.equal(await p.evaluate<boolean>("window.__offers.isTimeoutRemoval('request-3')"), false)
})

test('accept (and assignment) before the deadline: never reported as a timeout', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  await setOffers(p, `[${offer('attempt-4', 'request-4', 0, 3000)}, ${offer('attempt-5', 'request-5', 0, 3000)}]`)
  await sleep(800)
  await p.evaluate<void>("window.__offers.markHandled('attempt-4')") // provider tapped Accept
  await p.evaluate<void>("window.__offers.setAssigned(['request-5'])") // booking assigned to this provider
  await sleep(3500)
  await setOffers(p, '[]')
  await sleep(300)
  assert.deepEqual(await reports(p), [])
})

test('manual decline marks the attempt handled: no second (timeout) request', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  await setOffers(p, `[${offer('attempt-6', 'request-6', 0, 3000)}]`)
  await sleep(500)
  assert.equal(await p.evaluate<string | null>("window.__offers.getAttemptId('request-6')"), 'attempt-6')
  await p.evaluate<void>("window.__offers.markHandled('attempt-6')")
  await sleep(3500)
  assert.deepEqual(await reports(p), [])
})

test('scheduled offer (server expiry 60 s): provider timeout after 20 s-equivalent window while still listed, reported once', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  await p.evaluate<void>('window.__offers.setTimeoutSeconds(3)') // provider window 3 s (stands in for 20 s)
  await sleep(100)
  const o = await p.evaluate<unknown>(offer('attempt-7', 'request-7', 0, 60_000))
  for (let i = 0; i < 12; i++) { // polled every 400 ms for ~4.8 s: still a live offer on the server
    await setOffers(p, `[${js(o)}]`)
    await sleep(400)
    if (i === 1) assert.equal(await p.evaluate<number>('window.__offers.windowSeconds()'), 3, 'provider window, not the 60 s server expiry')
  }
  assert.deepEqual(await visibleOffers(p), [], 'hidden after the provider window although the server still lists it')
  const r = await reports(p)
  assert.deepEqual(r.map((x) => x.attemptId), ['attempt-7'], 'reported once although the offer stayed listed')
})

test('re-offer of the same booking with a new attempt is tracked and reported separately', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  await serveUntilExpiry(p, 'attempt-8a', 'request-8', 2000)
  await sleep(600)
  await serveUntilExpiry(p, 'attempt-8b', 'request-8', 2000)
  await sleep(600)
  assert.deepEqual((await reports(p)).map((x) => x.attemptId), ['attempt-8a', 'attempt-8b'])
})

test('app frozen in the background across the deadline: reported once on resume', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  await setOffers(p, `[${offer('attempt-9', 'request-9', 0, 2000)}]`)
  await sleep(500)
  await p.send('Page.setWebLifecycleState', { state: 'frozen' })
  await sleep(3500) // deadline passes while frozen (no timers, no polling)
  assert.equal((await p.send('Page.setWebLifecycleState', { state: 'active' })).error, undefined)
  await setOffers(p, '[]') // first poll after resume: the server already expired the offer
  await sleep(800)
  const r = await reports(p)
  assert.deepEqual(r.map((x) => x.attemptId), ['attempt-9'])
  assert.ok(r[0].reportedAtMs - r[0].deadlineMs >= 1000, `reported late, after resume (${r[0].reportedAtMs - r[0].deadlineMs} ms)`)
})

test('resume long after the deadline: stale timeout not reported (server sweep already advanced)', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  await setOffers(p, `[${offer('attempt-10', 'request-10', 0, 2000)}]`)
  await sleep(300)
  await p.evaluate<void>('window.__offers.setClockOffset(40_000)') // 40 s later on the device clock
  await p.evaluate<void>('window.__offers.resume()')
  await setOffers(p, '[]')
  await sleep(2500)
  assert.deepEqual(await reports(p), [])
  assert.equal(await p.evaluate<boolean>("window.__offers.isTimeoutRemoval('request-10')"), true)
})

test('device clock 90 s ahead, no server clock: offer shown expired at once, never accepted (server authoritative)', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  await p.evaluate<void>('window.__offers.setServerSkew(-90_000)') // server = device - 90 s
  await setOffers(p, `[${offer('attempt-11', 'request-11', 0, 20_000)}]`)
  await sleep(400)
  // Either still shown as expired or already hidden (countdown long over by the device clock).
  assert.ok(['expired', ''].includes(await countdown(p)), `never shows time the device cannot vouch for: ${await countdown(p)}`)
  assert.equal(await tapAccept(p), null)
  assert.deepEqual(await reports(p), [], 'too stale to report: the server sweep advances it')
})

test('device clock 90 s ahead WITH server Date sample: correct full window, ends before server expiry', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  await p.evaluate<void>('window.__offers.setServerSkew(-90_000)')
  await p.evaluate<void>('window.__offers.sampleServerDate()')
  await serveUntilExpiry(p, 'attempt-11b', 'request-11b', 3000)
  await sleep(1500)
  const samples = await p.evaluate<number[]>('window.__offers.countdownSamples()')
  assert.ok(samples[0] >= 2 && samples[0] <= 3, `countdown from the server window: ${samples}`)
  const [r] = await reports(p)
  assert.equal(r?.attemptId, 'attempt-11b')
})

test('device clock 45 s behind WITH server Date sample: window not extended past server expiry', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  await p.evaluate<void>('window.__offers.setServerSkew(45_000)') // server = device + 45 s
  await p.evaluate<void>('window.__offers.sampleServerDate()')
  // Offer created 1.5 s before the device first sees it, 3 s server window.
  const o = await p.evaluate<{ expires_at: string }>(offer('attempt-12', 'request-12', -1500, 3000))
  await setOffers(p, `[${js(o)}]`)
  await sleep(150)
  assert.ok(Number(await countdown(p)) <= 2, `only the remaining ~1.5 s shown: ${await countdown(p)}`)
  for (let i = 0; i < 30; i++) {
    const a = await tapAccept(p)
    if (a && a.outcome !== 'blocked_expired_ui') assert.equal(a.outcome, 'accepted', `accept sent ${a.serverLateMs} ms relative to server expiry`)
    if (await acceptDisabled(p)) break
    await sleep(50)
  }
  assert.equal(await acceptDisabled(p), true)
})

test('device clock behind, no server clock: offered_at bounds the offset; full window from first sight', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  await setOffers(p, `[${offer('attempt-12b', 'request-12b', 30_000, 3000)}]`)
  await sleep(300)
  assert.equal(await countdown(p), '3')
  await sleep(3400)
  assert.deepEqual((await reports(p)).map((x) => x.attemptId), ['attempt-12b'])
})

test('offer received with 1-4 s remaining: countdown shows only that, Accept disabled no later than server expiry', { skip: !chromePath && 'no Chrome' }, async () => {
  for (const leftMs of [1200, 2600, 4000]) {
    const p = await open()
    await p.evaluate<void>('window.__offers.sampleServerDate()')
    const id = `attempt-left-${leftMs}`
    const o = await p.evaluate<unknown>(offer(id, `request-left-${leftMs}`, -(20_000 - leftMs), 20_000))
    await setOffers(p, `[${js(o)}]`)
    await sleep(120)
    const shown = await countdown(p)
    assert.ok(shown === 'expired' || Number(shown) <= Math.ceil(leftMs / 1000), `left ${leftMs} ms, shown ${shown}`)
    // Tap Accept continuously: anything sent must reach the server before expires_at.
    const sent: Accept[] = []
    for (let i = 0; i < 120 && !(await acceptDisabled(p)); i++) {
      const a = await tapAccept(p)
      if (a) {
        sent.push(a)
        await p.evaluate<void>(`window.__offers.setOffers([${js(o)}])`) // keep the card
      }
      await sleep(40)
    }
    assert.equal(await acceptDisabled(p), true, 'card disabled at the end')
    // Taps in the <= 250 ms before the card repaints hit the handleAccept guard (blocked on the
    // device, no request). Every request actually sent reached the server before expires_at.
    const requests = sent.filter((a) => a.outcome !== 'blocked_expired_ui')
    assert.ok(requests.every((a) => a.outcome === 'accepted' && a.serverLateMs < 0), JSON.stringify(sent))
  }
})

test('offer received after its server expiry (retained / stale row): shown expired, Accept disabled', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  await p.evaluate<void>('window.__offers.sampleServerDate()')
  await setOffers(p, `[${offer('attempt-13', 'request-13', -21_000, 20_000)}]`)
  await sleep(150)
  assert.equal(await countdown(p) === 'expired' || (await visibleOffers(p)).length === 0, true)
  assert.equal(await tapAccept(p), null)
})

test('accept just before expiry is sent and accepted; just after expiry it is blocked on the device', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  await p.evaluate<void>('window.__offers.sampleServerDate()')
  const o = await p.evaluate<unknown>(offer('attempt-14', 'request-14', 0, 2000))
  await setOffers(p, `[${js(o)}]`)
  await sleep(700)
  const before = await tapAccept(p)
  assert.equal(before?.outcome, 'accepted')
  // second offer: wait past the deadline, then tap
  const o2 = await p.evaluate<unknown>(offer('attempt-15', 'request-15', 0, 1500))
  await setOffers(p, `[${js(o2)}]`)
  await sleep(1700)
  await setOffers(p, `[${js(o2)}]`) // a stale poll still lists it
  assert.equal(await tapAccept(p), null, 'no late accept request')
  assert.deepEqual((await p.evaluate<Accept[]>('window.__offers.accepts()')).map((a) => a.outcome), ['accepted'])
})

test('background across expiry, resume: card not actionable, timeout reported once', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  await p.evaluate<void>('window.__offers.sampleServerDate()')
  const o = await p.evaluate<unknown>(offer('attempt-16', 'request-16', 0, 2000))
  await setOffers(p, `[${js(o)}]`)
  await sleep(400)
  await p.send('Page.setWebLifecycleState', { state: 'frozen' })
  await sleep(3000)
  await p.send('Page.setWebLifecycleState', { state: 'active' })
  // Right on resume, before any poll: the retained card must not send an accept (either the
  // button is already disabled or the handleAccept guard blocks it on the device).
  const onResume = await tapAccept(p)
  assert.ok(onResume === null || onResume.outcome === 'blocked_expired_ui', JSON.stringify(onResume))
  await sleep(600)
  assert.deepEqual((await reports(p)).map((x) => x.attemptId), ['attempt-16'])
  assert.deepEqual(await visibleOffers(p), [], 'expired attempt hidden')
  assert.ok((await p.evaluate<Accept[]>('window.__offers.accepts()')).every((a) => a.outcome === 'blocked_expired_ui'))
})

test('stale timeout of an old attempt racing a newer attempt for the same booking: newer one untouched', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  const a = await p.evaluate<unknown>(offer('attempt-17a', 'request-17', 0, 1500))
  await setOffers(p, `[${js(a)}]`)
  await sleep(1300)
  // Re-dispatch: a new attempt for the same booking arrives while the old one's report is due.
  const b = await p.evaluate<unknown>(offer('attempt-17b', 'request-17', 0, 4000))
  await setOffers(p, `[${js(a)}, ${js(b)}]`)
  await sleep(700)
  await setOffers(p, `[${js(b)}]`)
  await sleep(300)
  assert.deepEqual((await reports(p)).map((x) => x.attemptId), ['attempt-17a'], 'old attempt reported once')
  assert.deepEqual(await visibleOffers(p), ['attempt-17b'], 'newer attempt still visible')
  assert.equal(await p.evaluate<string | null>("window.__offers.getAttemptId('request-17')"), 'attempt-17b')
  assert.equal(await p.evaluate<boolean>("window.__offers.isTimeoutRemoval('request-17')"), false)
  assert.equal((await tapAccept(p))?.outcome, 'accepted', 'newer attempt still actionable')
  await sleep(4500)
  assert.deepEqual((await reports(p)).map((x) => x.attemptId), ['attempt-17a'], 'accepted attempt never reported')
})

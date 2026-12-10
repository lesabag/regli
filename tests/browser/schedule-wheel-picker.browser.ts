// Component-level regression test for the scheduled-booking wheel picker, driven with real
// touch scroll gestures (Input.synthesizeScrollGesture, including momentum) in headless
// Chrome. It renders the real components through tests/browser/schedule-wheel-picker/.
//
//   npm run test:wheel-picker
//
// Needs a local Chrome/Chromium (CHROME_PATH overrides the lookup). Skipped when none is found.
// The bug it guards: the hour/minute shown in the wheel differed from the submitted
// scheduledFor (clamped selections stayed visible, programmatic scrolls committed values,
// confirmation was possible while a wheel was still moving).
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { createServer, type ViteDevServer } from 'vite'

const fixtureConfig = path.join(import.meta.dirname, 'schedule-wheel-picker', 'vite.config.ts')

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

type Wheel = { visible: string | null; accepted: string | null; left: number; right: number }
type Snapshot = {
  later: Record<'date' | 'hour' | 'minute', Wheel>
  laterHeaders: Record<string, number>
  repeat: Record<'hour' | 'minute', Wheel>
  repeatHeaders: Record<string, number>
  draft: string
  draftParts: Record<'date' | 'hour' | 'minute', string>
  dateLabel: string
  summary: string
  minValue: string
  firstDateLabels: string[]
  ctaEnabled: boolean
  settling: boolean
  hasUserModifiedSchedule: boolean
  confirmed: string | null
  payload: { scheduledFor: string } | null
  repeatStartTime: string
  timeZone: string
}

let vite: ViteDevServer | null = null
let chrome: ChildProcess | null = null
let profileDir: string | null = null
let page: Page | null = null
let baseUrl = ''

before(async () => {
  if (!chromePath) return
  const port = await freePort()
  vite = await createServer({ configFile: fixtureConfig, server: { port, strictPort: true, host: '127.0.0.1' } })
  await vite.listen()
  baseUrl = `http://127.0.0.1:${port}/`

  profileDir = mkdtempSync(path.join(tmpdir(), 'regli-wheel-picker-'))
  chrome = spawn(
    chromePath,
    ['--headless=new', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', `--user-data-dir=${profileDir}`, 'about:blank'],
    { stdio: 'ignore' },
  )
  const portFile = path.join(profileDir, 'DevToolsActivePort')
  for (let i = 0; i < 100 && !existsSync(portFile); i++) await sleep(100)
  const devtoolsPort = readFileSync(portFile, 'utf8').split('\n')[0]
  let wsUrl: string | undefined
  for (let i = 0; i < 50 && !wsUrl; i++) {
    try {
      const targets = (await (await fetch(`http://127.0.0.1:${devtoolsPort}/json/list`)).json()) as Array<{ type: string; webSocketDebuggerUrl: string }>
      wsUrl = targets.find((target) => target.type === 'page')?.webSocketDebuggerUrl
    } catch {
      // DevTools endpoint not ready yet
    }
    if (!wsUrl) await sleep(100)
  }
  assert.ok(wsUrl, 'Chrome DevTools page target not found')
  const ws = new WebSocket(wsUrl)
  await new Promise((resolve) => ws.addEventListener('open', resolve, { once: true }))
  page = new Page(ws)
  await page.send('Page.enable')
  await page.send('Runtime.enable')
  await page.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
  await page.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 })
})

after(async () => {
  chrome?.kill('SIGKILL')
  await vite?.close()
  if (profileDir) rmSync(profileDir, { recursive: true, force: true })
})

async function open(params: { now: string; lang?: 'en' | 'he'; tz?: string }): Promise<Page> {
  const p = page!
  await p.send('Emulation.setTimezoneOverride', { timezoneId: params.tz ?? 'Asia/Jerusalem' })
  await p.send('Page.navigate', { url: `${baseUrl}?now=${params.now}&lang=${params.lang ?? 'en'}` })
  for (let i = 0; i < 100; i++) {
    await sleep(100)
    if (await p.evaluate<boolean>('!!(window.__picker && window.__picker.ready)')) break
  }
  await waitSettled(p)
  return p
}

const snapshot = (p: Page) => p.evaluate<Snapshot>('window.__picker.snapshot()')
const violations = (p: Page) => p.evaluate<unknown[]>('window.__picker.violations')

async function waitSettled(p: Page, timeoutMs = 5000): Promise<Snapshot> {
  const start = Date.now()
  for (;;) {
    const snap = await snapshot(p)
    const aligned = Object.values(snap.later).every((wheel) => wheel.visible === wheel.accepted)
    if (!snap.settling && aligned) return snap
    if (Date.now() - start > timeoutMs) throw new Error(`wheels did not settle: ${JSON.stringify(snap)}`)
    await sleep(50)
  }
}

async function gesture(p: Page, root: 'later' | 'repeat', column: string, dy: number, fling = true) {
  const center = await p.evaluate<{ x: number; y: number }>(
    `(() => { const r = document.querySelector('#${root} [data-wheel-column="${column}"]').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`,
  )
  await p.send('Input.synthesizeScrollGesture', {
    x: center.x,
    y: center.y,
    yDistance: dy,
    speed: 800,
    gestureSourceType: 'touch',
    preventFling: !fling,
  })
}

const clickCta = (p: Page) => p.evaluate<void>(`document.querySelector('#cta').click()`)

function assertConsistent(snap: Snapshot, label: string) {
  for (const column of ['date', 'hour', 'minute'] as const) {
    const wheel = snap.later[column]
    assert.equal(wheel.visible, wheel.accepted, `${label}: ${column} wheel shows ${wheel.visible} but accepted ${wheel.accepted}`)
    assert.equal(wheel.accepted, snap.draftParts[column], `${label}: ${column} accepted ${wheel.accepted} but draft has ${snap.draftParts[column]}`)
  }
  assert.ok(snap.summary.endsWith(`${snap.draftParts.hour}:${snap.draftParts.minute}`), `${label}: summary ${snap.summary}`)
}

function assertConfirmedMatchesVisible(snap: Snapshot, label: string) {
  assert.ok(snap.confirmed, `${label}: nothing confirmed`)
  const visible = `${snap.later.date.visible}T${snap.later.hour.visible}:${snap.later.minute.visible}`
  assert.equal(snap.confirmed, visible, `${label}: confirmed ${snap.confirmed} but wheel shows ${visible}`)
  assert.equal(snap.draft, snap.confirmed, `${label}: draft`)
  assert.equal(snap.payload?.scheduledFor, snap.confirmed, `${label}: request payload`)
  assert.ok(snap.summary.endsWith(snap.confirmed.slice(11, 16)), `${label}: summary ${snap.summary}`)
}

const skip = chromePath ? false : 'Chrome/Chromium not found (set CHROME_PATH)'

for (const now of ['00:00', '00:05', '00:06', '00:20', '00:21']) {
  test(`midnight ${now}: untouched open commits nothing and keeps confirm disabled`, { skip }, async () => {
    const p = await open({ now: `2026-12-11T${now}` })
    const snap = await waitSettled(p)
    assert.equal(snap.draft, snap.minValue)
    assert.equal(snap.hasUserModifiedSchedule, false)
    assert.equal(snap.ctaEnabled, false)
    assertConsistent(snap, 'untouched')
    assert.deepEqual(await violations(p), [])
  })
}

test('rejected minute (below the minimum) snaps back visibly', { skip }, async () => {
  const p = await open({ now: '2026-12-11T00:06' })
  await gesture(p, 'later', 'minute', 300)
  const snap = await waitSettled(p)
  assert.equal(snap.draft, '2026-12-11T00:21')
  assertConsistent(snap, 'clamped minute')
  assert.deepEqual(await violations(p), [])
})

test('rapid confirm while a wheel is still moving is blocked; settled confirm submits the visible time', { skip }, async () => {
  const p = await open({ now: '2026-12-11T00:06' })
  await gesture(p, 'later', 'hour', -50)
  const moving = await snapshot(p)
  assert.equal(moving.ctaEnabled, false, 'confirm must be disabled while the hour wheel settles')
  await clickCta(p)
  assert.equal((await snapshot(p)).confirmed, null, 'a confirm during momentum must not submit')
  const settled = await waitSettled(p)
  assert.equal(settled.ctaEnabled, true)
  await clickCta(p)
  const done = await snapshot(p)
  assertConfirmedMatchesVisible(done, 'settled confirm')
  assert.deepEqual(await violations(p), [])
})

test('mouse wheel + confirm tap in the same frame is blocked (WebKit delivers the first scroll event late)', { skip }, async () => {
  const p = await open({ now: '2026-12-11T00:06' })
  await gesture(p, 'later', 'hour', -90, false)
  assert.equal((await waitSettled(p)).ctaEnabled, true)
  // One task: wheel input starts, the column begins to scroll, and the user taps confirm.
  await p.evaluate<void>(`(() => {
    const column = document.querySelector('#later [data-wheel-column="minute"]')
    column.dispatchEvent(new WheelEvent('wheel', { bubbles: true }))
    column.scrollTo({ top: 40 * 44, behavior: 'smooth' })
    document.querySelector('#cta').click()
  })()`)
  assert.equal((await snapshot(p)).confirmed, null, 'confirm in the same frame as wheel input must be rejected')
  const settled = await waitSettled(p)
  assert.equal(settled.draftParts.minute, '40')
  await clickCta(p)
  assertConfirmedMatchesVisible(await snapshot(p), 'after wheel')
  assert.deepEqual(await violations(p), [])
})

test('back-to-back gestures on several wheels: confirm waits for all of them', { skip }, async () => {
  const p = await open({ now: '2026-12-11T00:05', lang: 'he' })
  await gesture(p, 'later', 'hour', -90)
  await gesture(p, 'later', 'minute', 200)
  await gesture(p, 'later', 'date', -60)
  assert.equal((await snapshot(p)).ctaEnabled, false)
  await clickCta(p)
  assert.equal((await snapshot(p)).confirmed, null)
  const settled = await waitSettled(p)
  assertConsistent(settled, 'multi')
  await clickCta(p)
  assertConfirmedMatchesVisible(await snapshot(p), 'multi confirm')
  assert.deepEqual(await violations(p), [])
})

test('hour back to 00 below the minimum is clamped and shown', { skip }, async () => {
  const p = await open({ now: '2026-12-11T00:20' })
  await gesture(p, 'later', 'hour', -90, false)
  await waitSettled(p)
  await gesture(p, 'later', 'minute', 400)
  await waitSettled(p)
  await gesture(p, 'later', 'hour', 300)
  const snap = await waitSettled(p)
  assert.ok(snap.draft >= snap.minValue, `draft ${snap.draft} below min ${snap.minValue}`)
  assertConsistent(snap, 'hour clamp')
  await clickCta(p)
  assertConfirmedMatchesVisible(await snapshot(p), 'hour clamp confirm')
  assert.deepEqual(await violations(p), [])
})

test('programmatic scrolling never commits a value and snaps back', { skip }, async () => {
  const p = await open({ now: '2026-12-11T00:06' })
  await p.evaluate<void>(`document.querySelector('#later [data-wheel-column="hour"]').scrollTop = 5 * 44`)
  await sleep(100)
  const snap = await waitSettled(p)
  assert.equal(snap.draft, '2026-12-11T00:21')
  assert.equal(snap.hasUserModifiedSchedule, false)
  assert.equal(snap.ctaEnabled, false)
  assertConsistent(snap, 'programmatic')
})

test('tapping a row commits it and the wheel follows', { skip }, async () => {
  const p = await open({ now: '2026-12-11T00:06' })
  await p.evaluate<void>(`document.querySelector('#later [data-wheel-column="hour"] button[data-value="01"]').click()`)
  const snap = await waitSettled(p)
  assert.equal(snap.draft, '2026-12-11T01:21')
  assertConsistent(snap, 'tap')
})

test('reopening after confirm shows the confirmed time and requires a new change', { skip }, async () => {
  const p = await open({ now: '2026-12-11T00:06' })
  await gesture(p, 'later', 'hour', -90, false)
  assert.equal((await waitSettled(p)).ctaEnabled, true)
  await clickCta(p)
  const confirmed = (await snapshot(p)).confirmed
  assert.ok(confirmed)
  await p.evaluate<void>(`document.querySelector('#reopen').click()`)
  const snap = await waitSettled(p)
  assert.equal(snap.draft, confirmed)
  assert.equal(snap.ctaEnabled, false)
  assertConsistent(snap, 'reopen')
})

test('English: Date | Hour | Minute, headers aligned', { skip }, async () => {
  const p = await open({ now: '2026-12-11T10:00' })
  const snap = await snapshot(p)
  assert.ok(snap.later.date.right <= snap.later.hour.left, 'date left of hour')
  assert.ok(snap.later.hour.right <= snap.later.minute.left, 'hour left of minute')
  for (const column of ['date', 'hour', 'minute'] as const) {
    const cx = snap.laterHeaders[column]
    assert.ok(cx > snap.later[column].left && cx < snap.later[column].right, `${column} header over its wheel`)
  }
})

test('Hebrew: date stays on the right, time reads HH:mm left-to-right, headers aligned', { skip }, async () => {
  const p = await open({ now: '2026-12-11T10:00', lang: 'he' })
  const snap = await snapshot(p)
  assert.ok(snap.later.hour.right <= snap.later.minute.left, 'hour left of minute')
  assert.ok(snap.later.minute.right <= snap.later.date.left, 'date rightmost')
  for (const column of ['date', 'hour', 'minute'] as const) {
    const cx = snap.laterHeaders[column]
    assert.ok(cx > snap.later[column].left && cx < snap.later[column].right, `${column} header over its wheel`)
  }
  assert.match(snap.firstDateLabels[0], /^היום/)
})

for (const lang of ['en', 'he'] as const) {
  test(`23:50 (${lang}): the minimum 00:05 falls on tomorrow and is labelled Tomorrow`, { skip }, async () => {
    const p = await open({ now: '2026-12-10T23:50', lang })
    const snap = await snapshot(p)
    assert.equal(snap.draft, '2026-12-11T00:05')
    const tomorrow = lang === 'he' ? /^מחר/ : /^Tomorrow/
    assert.match(snap.firstDateLabels[0], tomorrow)
    assert.match(snap.dateLabel, tomorrow)
    assert.doesNotMatch(snap.firstDateLabels[1], lang === 'he' ? /^(היום|מחר)/ : /^(Today|Tomorrow)/)
  })
}

for (const [tz, now] of [
  ['Asia/Jerusalem', '2026-07-15T00:05'],
  ['America/New_York', '2026-12-11T00:05'],
  ['UTC', '2026-12-11T00:05'],
] as const) {
  test(`device timezone ${tz} (${now}): confirmed equals visible wall-clock time`, { skip }, async () => {
    const p = await open({ now, tz })
    assert.equal((await snapshot(p)).timeZone, tz)
    await gesture(p, 'later', 'hour', -50)
    await waitSettled(p)
    await clickCta(p)
    assertConfirmedMatchesVisible(await snapshot(p), tz)
    assert.deepEqual(await violations(p), [])
  })
}

test('recurring time wheels (shared WheelPickerColumn): HH:mm order in Hebrew, gesture commits the visible value', { skip }, async () => {
  const p = await open({ now: '2026-12-11T10:00', lang: 'he' })
  let snap = await snapshot(p)
  assert.ok(snap.repeat.hour.right <= snap.repeat.minute.left, 'hour left of minute')
  for (const column of ['hour', 'minute'] as const) {
    const cx = snap.repeatHeaders[column]
    assert.ok(cx > snap.repeat[column].left && cx < snap.repeat[column].right, `${column} header over its wheel`)
  }
  await gesture(p, 'repeat', 'hour', -90)
  await gesture(p, 'repeat', 'minute', -90)
  await waitSettled(p)
  for (let i = 0; i < 100 && (snap = await snapshot(p)).settling; i++) await sleep(50)
  assert.equal(snap.settling, false)
  assert.equal(snap.repeat.hour.visible, snap.repeat.hour.accepted)
  assert.equal(snap.repeat.minute.visible, snap.repeat.minute.accepted)
  assert.equal(snap.repeatStartTime, `${snap.repeat.hour.visible}:${snap.repeat.minute.visible}`)
  assert.notEqual(snap.repeatStartTime, '09:00')
})

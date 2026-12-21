// Browser-level reproduction / regression test: stale "No providers available" card after a
// scheduled booking is created (QA 2026-12-20 ~11:47 IL). Headless Chrome, real timers, the REAL
// ClientDashboard + useClientFlow (tests/browser/stale-no-provider/, fake in-memory Supabase).
//
//   node --test --test-concurrency=1 --experimental-strip-types tests/browser/stale-no-provider.browser.ts
//
// Needs a local Chrome/Chromium (CHROME_PATH overrides the lookup). Skipped when none is found.
// "card" = the SearchingSheet rendered by ClientDashboard with mode='empty' (the black
// no-provider card); 'matching' = the searching sheet; null = no sheet.
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { createServer, type ViteDevServer } from 'vite'

const fixtureConfig = path.join(import.meta.dirname, 'stale-no-provider', 'vite.config.ts')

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

let vite: ViteDevServer | null = null
let chrome: ChildProcess | null = null
let profileDir: string | null = null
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
  profileDir = mkdtempSync(path.join(tmpdir(), 'regli-stale-card-'))
  chrome = spawn(
    chromePath,
    ['--headless=new', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', `--user-data-dir=${profileDir}`, '--window-size=390,844', 'about:blank'],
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
      // not ready yet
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

const PAGE_HELPERS = `
window.__state = () => {
  const f = window.__flow
  const el = document.querySelector('[data-testid=searching-sheet]')
  return {
    card: el ? el.getAttribute('data-mode') : null,
    screenState: f.screenState,
    currentJobId: f.currentJob ? f.currentJob.id : null,
    currentSds: f.currentJob ? f.currentJob.smart_dispatch_state : null,
    notice: f.availabilityNotice ? f.availabilityNotice.title : null,
    upcoming: f.upcomingJobs.map((j) => j.id),
    sheetService: window.__sheet ? window.__sheet.serviceType : null,
    completionJobId: f.completionJob ? f.completionJob.jobId : null,
    error: f.error || null,
  }
}
window.__localIn = (min) => {
  const d = new Date(Date.now() + min * 60000); const p = (n) => String(n).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T' + p(d.getHours()) + ':' + p(d.getMinutes())
}
window.__book = async (timing, service, minutesAhead) => {
  window.__flow.setLocation('Test St 1, Tel Aviv')
  await new Promise((r) => setTimeout(r, 50))
  const before = window.__db.rows().length
  await window.__flow.requestWalk({
    requestServiceType: service, selectedBookingService: service,
    profileServiceTypes: null, legacyProfileServiceType: null,
    dogNameOverride: 'Fixture', notesOverride: null,
    durationOverride: '20min', durationMinutesOverride: 120, priceOverrideILS: 120,
    bookingTimingOverride: timing,
    scheduledForOverride: timing === 'scheduled' ? window.__localIn(minutesAhead) : null,
  })
  const rows = window.__db.rows()
  return rows.length > before ? rows[rows.length - 1].id : null
}
window.__tapSheetPrimary = () => {
  const b = document.querySelector('[data-testid=searching-sheet] button'); if (!b) return false; b.click(); return true
}
`

type State = {
  card: 'empty' | 'matching' | null
  screenState: string
  currentJobId: string | null
  currentSds: string | null
  notice: string | null
  upcoming: string[]
  sheetService: string | null
  completionJobId: string | null
  error: string | null
}

async function open(): Promise<Page> {
  if (pageTargetId) await browser!.send('Target.closeTarget', { targetId: pageTargetId })
  const created = await browser!.send('Target.createTarget', { url: 'about:blank' })
  pageTargetId = (created.result as { targetId: string }).targetId
  const p = await connect(`ws://127.0.0.1:${devtoolsPort}/devtools/page/${pageTargetId}`)
  await p.send('Page.enable')
  await p.send('Runtime.enable')
  await p.send('Emulation.setFocusEmulationEnabled', { enabled: true })
  await p.send('Page.navigate', { url: baseUrl })
  for (let i = 0; i < 200; i++) {
    await sleep(100)
    const ready = await p.evaluate<boolean>('!!(window.__flow && window.__db && window.__flow.savedCard)').catch(() => false)
    if (ready) {
      await p.evaluate(PAGE_HELPERS)
      await sleep(300) // cold-start hydration settled
      return p
    }
  }
  const diag = await p.evaluate<unknown>('({ flow: !!window.__flow, db: !!window.__db, savedCard: window.__flow ? window.__flow.savedCard : null, root: document.getElementById("root")?.innerHTML.slice(0, 300) })').catch((e) => String(e))
  throw new Error('fixture did not become ready: ' + JSON.stringify(diag))
}

const state = (p: Page) => p.evaluate<State>('window.__state()')
const settle = () => sleep(600)
const book = async (p: Page, timing: 'asap' | 'scheduled', service = 'baby_sitter', minutesAhead = 30) => {
  const id = await p.evaluate<string | null>(`window.__book(${JSON.stringify(timing)}, ${JSON.stringify(service)}, ${minutesAhead})`)
  assert.ok(id, `booking (${timing}) was not created`)
  await settle()
  return id!
}
const update = async (p: Page, id: string, patch: Record<string, unknown>) => {
  await p.evaluate(`window.__db.update(${JSON.stringify(id)}, ${JSON.stringify(patch)})`)
  await settle()
}
const EXHAUSTED = { smart_dispatch_state: 'exhausted', smart_dispatch_last_error: 'All candidates exhausted' }
const DISPATCHING = { dispatch_state: 'dispatched', smart_dispatch_state: 'dispatching' }
// Foreground / focus hydration (authoritative full refresh), as on app resume.
const refocus = async (p: Page) => {
  await sleep(2700) // FOREGROUND_HYDRATION_DEDUPE_MS
  await p.evaluate(`window.dispatchEvent(new Event('focus'))`)
  await settle()
}
const tapTryAgain = async (p: Page) => {
  assert.equal(await p.evaluate<boolean>('window.__tapSheetPrimary()'), true, 'no sheet button')
  await settle()
}
const log: Record<string, unknown> = {}
const record = (name: string, value: unknown) => { log[name] = value; console.log(`[repro] ${name}: ${JSON.stringify(value)}`) }

// ---- Legitimate no-provider results for the CURRENT booking must appear -------------------

test('L1 ASAP booking exhausted -> card for that booking', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  const a = await book(p, 'asap')
  assert.equal((await state(p)).card, 'matching')
  await update(p, a, EXHAUSTED)
  const s = await state(p)
  record('L1', s)
  assert.equal(s.card, 'empty')
  assert.equal(s.currentJobId, a)
})

test('L2 scheduled booking enters dispatch then exhausts -> card for that booking', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  const b = await book(p, 'scheduled', 'baby_sitter', 30)
  assert.equal((await state(p)).card, null)
  await update(p, b, DISPATCHING)
  await refocus(p) // the client adopts a dispatched scheduled booking on hydration
  assert.equal((await state(p)).card, 'matching')
  await update(p, b, EXHAUSTED)
  const s = await state(p)
  record('L2', s)
  assert.equal(s.card, 'empty')
  assert.equal(s.currentJobId, b)
})

// ---- Scenarios ----------------------------------------------------------------------------

test('S1a exhausted ASAP, "Try again", then scheduled booking -> no card', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  const a = await book(p, 'asap')
  await update(p, a, EXHAUSTED)
  await tapTryAgain(p)
  const dismissed = await state(p)
  assert.equal(dismissed.card, null, 'card dismissed')
  await refocus(p)
  assert.equal((await state(p)).card, null, 'dismissed exhausted row stays dismissed on hydration')
  const b = await book(p, 'scheduled', 'baby_sitter', 30)
  const after = await state(p)
  await refocus(p)
  const later = await state(p)
  record('S1a', { a, b, dismissed, after, later })
  assert.equal(after.card, null, `stale card after scheduled booking: ${JSON.stringify(after)}`)
  assert.equal(later.card, null, `stale card persists on hydration: ${JSON.stringify(later)}`)
})

test('S1b exhausted ASAP card still shown, then scheduled booking -> no card', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  const a = await book(p, 'asap')
  await update(p, a, EXHAUSTED)
  const b = await book(p, 'scheduled', 'baby_sitter', 30)
  const after = await state(p)
  await refocus(p)
  const later = await state(p)
  record('S1b', { a, b, after, later })
  assert.equal(after.card, null, `stale card after scheduled booking: ${JSON.stringify(after)}`)
  assert.equal(later.card, null, `stale card persists on hydration: ${JSON.stringify(later)}`)
})

test('S2 exhausted scheduled booking, "Try again", then another scheduled booking -> no card', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  const a = await book(p, 'scheduled', 'baby_sitter', 30)
  await update(p, a, DISPATCHING)
  await refocus(p)
  await update(p, a, EXHAUSTED)
  assert.equal((await state(p)).card, 'empty', 'legit card for the scheduled booking')
  await tapTryAgain(p)
  const b = await book(p, 'scheduled', 'baby_sitter', 40)
  const after = await state(p)
  await refocus(p)
  const later = await state(p)
  record('S2', { a, b, after, later })
  assert.equal(after.card, null, `stale card: ${JSON.stringify(after)}`)
  assert.equal(later.card, null, `stale card persists: ${JSON.stringify(later)}`)
})

test('S3 cancel an active ASAP search, then scheduled booking -> no card', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  const a = await book(p, 'asap')
  assert.equal((await state(p)).card, 'matching')
  await p.evaluate('window.__flow.cancelSearch()')
  await settle()
  const b = await book(p, 'scheduled', 'baby_sitter', 30)
  const after = await state(p)
  await refocus(p)
  const later = await state(p)
  record('S3', { a, b, after, later })
  assert.equal(after.card, null)
  assert.equal(later.card, null)
})

test('S4a exhausted ASAP dismissed, background/resume, then scheduled booking -> no card', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  const a = await book(p, 'asap')
  await update(p, a, EXHAUSTED)
  await tapTryAgain(p)
  await p.send('Page.setWebLifecycleState', { state: 'frozen' })
  await sleep(1500)
  await p.send('Page.setWebLifecycleState', { state: 'active' })
  await refocus(p)
  const resumed = await state(p)
  const b = await book(p, 'scheduled', 'baby_sitter', 30)
  const after = await state(p)
  record('S4a', { a, b, resumed, after })
  assert.equal(resumed.card, null, 'dismissed card does not come back on resume')
  assert.equal(after.card, null, `stale card: ${JSON.stringify(after)}`)
})

test('S4b exhausted ASAP, app restarted (cold start), then scheduled booking -> no card', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  const a = await book(p, 'asap')
  await update(p, a, EXHAUSTED)
  // Cold start: same backend rows, fresh JS state (reload keeps window.__db? no - re-seed).
  const rows = await p.evaluate<unknown[]>('window.__db.rows()')
  const p2 = await open()
  await p2.evaluate(`(${JSON.stringify(rows)}).forEach((r) => window.__db.insert(r))`)
  await refocus(p2)
  const coldStart = await state(p2)
  const b = await book(p2, 'scheduled', 'baby_sitter', 30)
  const after = await state(p2)
  record('S4b', { a, b, coldStart, after })
  assert.equal(coldStart.card, null, 'an exhausted booking from a previous session is not re-shown')
  assert.equal(after.card, null)
})

test('S5a delayed exhaustion event of the earlier booking after a new ASAP booking -> current search kept', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  const a = await book(p, 'asap')
  await update(p, a, EXHAUSTED)
  await tapTryAgain(p)
  const b = await book(p, 'asap')
  await p.evaluate(`window.__db.emitRow(window.__db.rows().find((r) => r.id === ${JSON.stringify(a)}))`)
  await settle()
  const after = await state(p)
  record('S5a', { a, b, after })
  assert.equal(after.card, 'matching')
  assert.equal(after.currentJobId, b)
})

test('S5b delayed exhaustion event of the earlier booking after a new scheduled booking -> no card', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  const a = await book(p, 'asap')
  await update(p, a, EXHAUSTED)
  await tapTryAgain(p)
  // Hold the post-create hydration so only the (late) Realtime event can change state.
  await p.evaluate('window.__db.holdCurrentReads()')
  const id = p.evaluate<string | null>(`window.__book('scheduled', 'baby_sitter', 30)`)
  await sleep(400)
  const beforeEvent = await state(p)
  await p.evaluate(`window.__db.emitRow(window.__db.rows().find((r) => r.id === ${JSON.stringify(a)}))`)
  await settle()
  const afterEvent = await state(p)
  await p.evaluate('window.__db.releaseReads()')
  const b = await id
  await settle()
  record('S5b', { a, b, beforeEvent, afterEvent })
  assert.equal(beforeEvent.card, null)
  assert.equal(afterEvent.card, null, `stale exhaustion event re-shows the card: ${JSON.stringify(afterEvent)}`)
})

test('S6 delayed polling response (issued before exhaustion was dismissed) after a new scheduled booking -> no card', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  const a = await book(p, 'asap')
  await update(p, a, EXHAUSTED)
  await tapTryAgain(p)
  // A hydration snapshot of the old exhausted row, delivered late (after the new booking).
  await sleep(2700)
  await p.evaluate('window.__db.holdReads()')
  await p.evaluate(`window.dispatchEvent(new Event('focus'))`)
  await sleep(200)
  await p.evaluate('window.__db.releaseReads()')
  await settle()
  const beforeBooking = await state(p)
  await p.evaluate('window.__db.setReadDelay(1500)')
  const b = await book(p, 'scheduled', 'baby_sitter', 30)
  await sleep(1500)
  await p.evaluate('window.__db.setReadDelay(0)')
  const after = await state(p)
  record('S6', { a, b, beforeBooking, after })
  assert.equal(beforeBooking.card, null)
  assert.equal(after.card, null, `stale card: ${JSON.stringify(after)}`)
})

test('S7 service type switch: exhausted babysitter ASAP dismissed, then scheduled dog walker -> no card', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  const a = await book(p, 'asap', 'baby_sitter')
  await update(p, a, EXHAUSTED)
  await tapTryAgain(p)
  const b = await book(p, 'scheduled', 'dog_walker', 30)
  const after = await state(p)
  record('S7', { a, b, after })
  assert.equal(after.card, null, `stale card: ${JSON.stringify(after)}`)
})

test('L3 after the scheduled booking, the NEW booking dispatches and exhausts -> its own card', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  const a = await book(p, 'asap')
  await update(p, a, EXHAUSTED)
  await tapTryAgain(p)
  const b = await book(p, 'scheduled', 'baby_sitter', 30)
  await update(p, b, DISPATCHING)
  await refocus(p)
  const dispatching = await state(p)
  await update(p, b, EXHAUSTED)
  const exhausted = await state(p)
  record('L3', { a, b, dispatching, exhausted })
  assert.equal(dispatching.card, 'matching')
  assert.equal(dispatching.currentJobId, b)
  assert.equal(exhausted.card, 'empty')
  assert.equal(exhausted.currentJobId, b)
})

// ---- Additional edge cases (implementation review) ----------------------------------------

const lateEvent = (p: Page, id: string) =>
  p.evaluate(`window.__db.emitRow(window.__db.rows().find((r) => r.id === ${JSON.stringify(id)}))`)

test('E1 current job already cleared (newer exhausted row shadowed it) while the flow still points at an exhausted booking -> never resurrected', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  const a = await book(p, 'asap')
  await update(p, a, EXHAUSTED)
  assert.equal((await state(p)).card, 'empty')
  // A scheduled booking dispatched and exhausted between two idle polls (no Realtime for it reaches
  // this flow): it is the newest exhausted row, does not belong to the flow, so hydration clears the
  // current job WITHOUT dismissing A. currentJob = null, lastActive = A, dismissed = none.
  const x = await p.evaluate<{ id: string }>(`window.__db.insert({ booking_timing: 'scheduled', scheduled_for: new Date(Date.now() + 600000).toISOString(), dispatch_state: 'dispatched', smart_dispatch_state: 'exhausted', smart_dispatch_last_error: 'All candidates exhausted' })`)
  await refocus(p)
  const shadowed = await state(p)
  // (A's no-provider notice may still be displayed here; the state under test is currentJob = null.)
  assert.equal(shadowed.currentJobId, null, `precondition: ${JSON.stringify(shadowed)}`)
  const c = await book(p, 'scheduled', 'baby_sitter', 30)
  const afterCreate = await state(p)
  await lateEvent(p, a)
  await settle()
  const afterLateEvent = await state(p)
  // X leaves the current rows (cancelled), so A becomes the newest exhausted row again.
  await p.evaluate(`window.__db.patch(${JSON.stringify(x.id)}, { status: 'cancelled', smart_dispatch_state: 'cancelled' })`)
  await refocus(p)
  const afterShadowGone = await state(p)
  record('E1', { a, x: x.id, c, shadowed, afterCreate, afterLateEvent, afterShadowGone })
  assert.equal(afterCreate.card, null, `after create: ${JSON.stringify(afterCreate)}`)
  assert.equal(afterLateEvent.card, null, `late Realtime event: ${JSON.stringify(afterLateEvent)}`)
  assert.equal(afterShadowGone.card, null, `hydration after the shadowing row left: ${JSON.stringify(afterShadowGone)}`)
})

test('E2 current job changes during the in-flight scheduled request (live search exhausts meanwhile) -> no resurrection after success', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  const a = await book(p, 'asap')
  assert.equal((await state(p)).card, 'matching')
  await p.evaluate(`window.__db.holdInvoke('create-payment-intent')`)
  const pending = p.evaluate<string | null>(`window.__book('scheduled', 'baby_sitter', 30)`)
  await sleep(300)
  await update(p, a, EXHAUSTED) // Realtime: A exhausts while the scheduled request is in flight
  const during = await state(p)
  await p.evaluate(`window.__db.releaseInvoke('create-payment-intent')`)
  const c = await pending
  await settle()
  const afterCreate = await state(p)
  await refocus(p)
  await lateEvent(p, a)
  await settle()
  const later = await state(p)
  record('E2', { a, c, during, afterCreate, later })
  assert.equal(during.card, 'empty', 'A exhaustion shown while the request is in flight')
  assert.ok(c)
  assert.equal(afterCreate.card, null, `after create: ${JSON.stringify(afterCreate)}`)
  assert.equal(later.card, null, `later: ${JSON.stringify(later)}`)
})

test('E3 several delayed polling and Realtime responses from two earlier bookings -> no card', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  const a = await book(p, 'asap', 'baby_sitter')
  await update(p, a, EXHAUSTED)
  await tapTryAgain(p)
  const b = await book(p, 'asap', 'dog_walker')
  await update(p, b, EXHAUSTED)
  await tapTryAgain(p)
  // Stale hydration snapshot (both exhausted rows, no new booking) issued now, delivered later.
  await sleep(2700)
  await p.evaluate('window.__db.holdReads()')
  await p.evaluate(`window.dispatchEvent(new Event('focus'))`)
  await sleep(200)
  await p.evaluate('window.__db.releaseReads()')
  await p.evaluate('window.__db.setReadDelay(800)')
  const c = await book(p, 'scheduled', 'baby_sitter', 30)
  for (let i = 0; i < 3; i++) {
    await lateEvent(p, a)
    await lateEvent(p, b)
    await sleep(150)
  }
  await sleep(1200)
  await p.evaluate('window.__db.setReadDelay(0)')
  await refocus(p)
  await lateEvent(p, b)
  await refocus(p)
  const after = await state(p)
  record('E3', { a, b, c, after })
  assert.equal(after.card, null, `stale card: ${JSON.stringify(after)}`)
})

test('E4 a dismissed exhausted booking is never re-adopted (hydration + Realtime, before and after a scheduled booking)', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  const a = await book(p, 'asap')
  await update(p, a, EXHAUSTED)
  await tapTryAgain(p)
  await lateEvent(p, a)
  await refocus(p)
  const beforeCreate = await state(p)
  const c = await book(p, 'scheduled', 'baby_sitter', 30)
  await lateEvent(p, a)
  await refocus(p)
  await lateEvent(p, a)
  await settle()
  const after = await state(p)
  record('E4', { a, c, beforeCreate, after })
  assert.equal(beforeCreate.card, null)
  assert.equal(after.card, null, `re-adopted: ${JSON.stringify(after)}`)
})

test('E5 previous exhausted card NOT dismissed, scheduled booking, then the NEW booking exhausts -> card for the new booking', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  const a = await book(p, 'asap')
  await update(p, a, EXHAUSTED)
  const c = await book(p, 'scheduled', 'baby_sitter', 30)
  assert.equal((await state(p)).card, null)
  await update(p, c, DISPATCHING)
  await refocus(p)
  const dispatching = await state(p)
  await update(p, c, EXHAUSTED)
  const exhausted = await state(p)
  await refocus(p)
  const later = await state(p)
  record('E5', { a, c, dispatching, exhausted, later })
  assert.equal(dispatching.card, 'matching')
  assert.equal(dispatching.currentJobId, c)
  assert.equal(exhausted.card, 'empty')
  assert.equal(exhausted.currentJobId, c)
  assert.equal(later.card, 'empty', 'legitimate card for the new booking stays on hydration')
  assert.equal(later.currentJobId, c)
})

test('E6 an unrelated active booking keeps its completion detection after a scheduled booking', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  const j = await book(p, 'asap', 'dog_walker')
  await update(p, j, { status: 'accepted', walker_id: 'walker-1', smart_dispatch_state: 'assigned', service_started_at: new Date().toISOString() })
  await refocus(p)
  const active = await state(p)
  const c = await book(p, 'scheduled', 'baby_sitter', 60)
  await refocus(p)
  const afterCreate = await state(p)
  // Completed on the server, no Realtime delivered; completion time outside the 30-min "recent"
  // window, so ONLY the flow's own completion detection (lastActiveJobIdRef) can surface it.
  const old = new Date(Date.now() - 3 * 3600_000).toISOString()
  await p.evaluate(`window.__db.patch(${JSON.stringify(j)}, { status: 'completed', service_completed_at: ${JSON.stringify(old)} })`)
  await refocus(p)
  await refocus(p) // active -> idle (current-only refresh), then a full hydration
  const completed = await state(p)
  record('E6', { j, c, active, afterCreate, completed })
  assert.equal(active.currentJobId, j)
  assert.equal(afterCreate.currentJobId, j, 'active booking re-adopted after the scheduled booking')
  assert.equal(completed.completionJobId, j, `completion prompt for the active booking: ${JSON.stringify(completed)}`)
  assert.notEqual(completed.card, 'empty')
})

test('E7 a FAILED scheduled submission does not dismiss the legitimate exhausted result of the current booking', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  const a = await book(p, 'asap')
  await update(p, a, EXHAUSTED)
  assert.equal((await state(p)).card, 'empty')
  await p.evaluate(`window.__db.failInvoke('create-payment-intent', 'Your card was declined.')`)
  const id = await p.evaluate<string | null>(`window.__book('scheduled', 'baby_sitter', 30)`)
  await settle()
  const afterFail = await state(p)
  await p.evaluate(`window.__db.failInvoke('create-payment-intent', null)`)
  await refocus(p)
  await lateEvent(p, a)
  await settle()
  const later = await state(p)
  record('E7', { a, id, afterFail, later })
  assert.equal(id, null, 'no booking created')
  assert.ok(afterFail.error, 'error surfaced')
  // Pre-existing (unchanged): the requestWalk catch block clears the current job, so the card is
  // hidden until the next hydration. The result must NOT be dismissed: it comes back.
  assert.equal(later.card, 'empty')
  assert.equal(later.currentJobId, a)
})

test('E8 consecutive scheduled bookings never resurrect older exhausted requests; the last one still gets its own card', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  const a = await book(p, 'asap')
  await update(p, a, EXHAUSTED)
  const states: State[] = []
  const ids: string[] = []
  for (const minutes of [30, 45, 60]) {
    ids.push(await book(p, 'scheduled', 'baby_sitter', minutes))
    await lateEvent(p, a)
    await refocus(p)
    states.push(await state(p))
  }
  const last = ids[ids.length - 1]
  await update(p, last, DISPATCHING)
  await refocus(p)
  await update(p, last, EXHAUSTED)
  const lastExhausted = await state(p)
  // Then one more scheduled booking: the last one's (dismissed-by-moving-on) card must not return.
  const d = await book(p, 'scheduled', 'baby_sitter', 75)
  await lateEvent(p, last)
  await lateEvent(p, a)
  await refocus(p)
  const final = await state(p)
  record('E8', { a, ids, d, states, lastExhausted, final })
  states.forEach((s, i) => assert.equal(s.card, null, `after scheduled #${i + 1}: ${JSON.stringify(s)}`))
  assert.equal(lastExhausted.card, 'empty')
  assert.equal(lastExhausted.currentJobId, last)
  assert.equal(final.card, null, `final: ${JSON.stringify(final)}`)
})

test('E9 scheduled booking while an ASAP search is still live -> that search later exhausting still shows its card', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  const j = await book(p, 'asap', 'dog_walker')
  assert.equal((await state(p)).card, 'matching')
  const c = await book(p, 'scheduled', 'baby_sitter', 30)
  await refocus(p)
  const afterCreate = await state(p)
  await update(p, j, EXHAUSTED)
  const exhausted = await state(p)
  await refocus(p)
  const later = await state(p)
  record('E9', { j, c, afterCreate, exhausted, later })
  assert.equal(afterCreate.card, 'matching', `live search re-adopted: ${JSON.stringify(afterCreate)}`)
  assert.equal(afterCreate.currentJobId, j)
  assert.equal(exhausted.card, 'empty', `legitimate card: ${JSON.stringify(exhausted)}`)
  assert.equal(exhausted.currentJobId, j)
  assert.equal(later.card, 'empty')
})

test('E6b the active booking completes WHILE the scheduled request is in flight -> its completion is still detected', { skip: !chromePath && 'no Chrome' }, async () => {
  const p = await open()
  const j = await book(p, 'asap', 'dog_walker')
  await update(p, j, { status: 'accepted', walker_id: 'walker-1', smart_dispatch_state: 'assigned', service_started_at: new Date().toISOString() })
  await refocus(p)
  assert.equal((await state(p)).currentJobId, j)
  await p.evaluate(`window.__db.holdInvoke('create-payment-intent')`)
  const pending = p.evaluate<string | null>(`window.__book('scheduled', 'baby_sitter', 60)`)
  await sleep(300)
  // Completed on the server during the request; no Realtime; outside the 30-min "recent" window, so
  // only the flow's completion detection (lastActiveJobIdRef) can surface it.
  const old = new Date(Date.now() - 3 * 3600_000).toISOString()
  await p.evaluate(`window.__db.patch(${JSON.stringify(j)}, { status: 'completed', service_completed_at: ${JSON.stringify(old)} })`)
  await p.evaluate(`window.__db.releaseInvoke('create-payment-intent')`)
  const c = await pending
  await settle()
  await refocus(p)
  const completed = await state(p)
  record('E6b', { j, c, completed })
  assert.ok(c)
  assert.equal(completed.completionJobId, j, `completion prompt for the active booking: ${JSON.stringify(completed)}`)
})

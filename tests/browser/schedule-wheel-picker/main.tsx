// Entry for the schedule wheel picker fixture (see Fixture.tsx).
// Query: ?now=YYYY-MM-DDTHH:mm (fake device clock), ?lang=en|he, ?auto=hour:2,minute:5 (WebKit run)
import { createRoot } from 'react-dom/client'
import i18n from '../../../src/i18n'
import { Fixture } from './Fixture'
import { api, isRtl, lang, query } from './pickerApi'

const fakeNow = query.get('now')
if (fakeNow) {
  const RealDate = Date
  const [d, t] = fakeNow.split('T')
  const [y, mo, da] = d.split('-').map(Number)
  const [h, mi] = t.split(':').map(Number)
  const delta = new RealDate(y, mo - 1, da, h, mi, 30).getTime() - RealDate.now()
  class FakeDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(RealDate.now() + delta)
      else super(...(args as [number]))
    }
    static now() {
      return RealDate.now() + delta
    }
  }
  ;(globalThis as { Date: DateConstructor }).Date = FakeDate as unknown as DateConstructor
}

document.documentElement.lang = lang
document.documentElement.dir = isRtl ? 'rtl' : 'ltr'

// Every frame: whenever confirmation is possible, each wheel must show the accepted value
// and the accepted values must equal the draft.
function watchInvariant() {
  const snap = api.snapshot() as {
    later?: Record<string, { visible: string | null; accepted: string | null }>
    draftParts?: Record<string, string>
    ctaEnabled?: boolean
  }
  if (snap.ctaEnabled && snap.later && snap.draftParts) {
    const mismatch = Object.entries(snap.later).filter(
      ([column, wheel]) => wheel.visible !== wheel.accepted || wheel.accepted !== snap.draftParts![column],
    )
    if (mismatch.length > 0 && api.violations.length < 20) {
      api.violations.push({ at: Math.round(performance.now()), mismatch })
    }
  }
  requestAnimationFrame(watchInvariant)
}

await i18n.changeLanguage(lang)
createRoot(document.getElementById('root')!).render(<Fixture />)
requestAnimationFrame(watchInvariant)

// ?auto=hour:2,minute:5 — scripted run for engines without CDP (iOS Simulator / WebKit).
// Each step marks a user wheel gesture, smooth-scrolls the column to the row, immediately
// tries to confirm (must be blocked while moving), then waits and records the result on the page.
const auto = query.get('auto')
if (auto) {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
  const out = document.createElement('pre')
  out.id = 'auto'
  out.style.cssText = 'font-size:11px;white-space:pre-wrap;direction:ltr;text-align:left;padding:8px;background:#fff'
  document.body.prepend(out)
  const line = (text: string) => {
    out.textContent += `${text}\n`
  }
  const describe = () => {
    const snap = api.snapshot() as {
      later: Record<string, { visible: string | null; accepted: string | null }>
      draft: string
      summary: string
      ctaEnabled: boolean
      settling: boolean
      confirmed: string | null
      payload: { scheduledFor: string } | null
    }
    const wheel = (column: string) => `${snap.later[column].visible}/${snap.later[column].accepted}`
    return `visible/accepted date=${wheel('date')} hour=${wheel('hour')} min=${wheel('minute')} | draft=${snap.draft} summary="${snap.summary}" cta=${snap.ctaEnabled} settling=${snap.settling} confirmed=${snap.confirmed} payload=${snap.payload?.scheduledFor ?? null}`
  }
  void (async () => {
    while (!api.ready) await sleep(50)
    await sleep(1500)
    line(`UA ${navigator.userAgent.match(/(iPhone|Mac).*?(Version\/[\d.]+|Chrome\/[\d.]+)/)?.[0] ?? ''}`)
    line(`tz ${Intl.DateTimeFormat().resolvedOptions().timeZone} | open: ${describe()}`)
    for (const step of auto.split(',')) {
      const [column, index] = step.split(':')
      const el = document.querySelector<HTMLElement>(`#later [data-wheel-column="${column}"]`)!
      el.dispatchEvent(new WheelEvent('wheel', { bubbles: true }))
      el.scrollTo({ top: Number(index) * 44, behavior: 'smooth' })
      await sleep(30)
      const ctaWhileMoving = !(document.querySelector('#cta') as HTMLButtonElement).disabled
      ;(document.querySelector('#cta') as HTMLButtonElement).click()
      line(`${step} while moving: cta=${ctaWhileMoving} confirmed=${(api.snapshot() as { confirmed: string | null }).confirmed}`)
      await sleep(1500)
      line(`${step} settled: ${describe()}`)
    }
    ;(document.querySelector('#cta') as HTMLButtonElement).click()
    await sleep(300)
    line(`confirm: ${describe()}`)
    line(`violations=${api.violations.length}`)
  })()
}

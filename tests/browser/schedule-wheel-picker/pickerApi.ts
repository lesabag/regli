// Shared state for the fixture page: query params and the window.__picker test API.
export const query = new URLSearchParams(location.search)
export const lang = query.get('lang') === 'he' ? 'he' : 'en'
export const isRtl = lang === 'he'

export type Snapshot = Record<string, unknown>
type PickerApi = { ready: boolean; snapshot: () => Snapshot; violations: Snapshot[] }
export const api: PickerApi = { ready: false, snapshot: () => ({}), violations: [] }
;(window as unknown as { __picker: PickerApi }).__picker = api

export function readWheels(rootSelector: string) {
  const root = document.querySelector(rootSelector)
  const out: Record<string, { visible: string | null; accepted: string | null; left: number; right: number }> = {}
  if (!root) return out
  const highlight = root.querySelector('[data-wheel-highlight]')!.getBoundingClientRect()
  const center = highlight.top + highlight.height / 2
  root.querySelectorAll<HTMLElement>('[data-wheel-column]').forEach((column) => {
    const buttons = [...column.querySelectorAll<HTMLButtonElement>('button[data-value]')]
    let visible: string | null = null
    let best = Infinity
    for (const button of buttons) {
      const rect = button.getBoundingClientRect()
      const distance = Math.abs(rect.top + rect.height / 2 - center)
      if (distance < best) {
        best = distance
        visible = button.dataset.value ?? null
      }
    }
    const accepted = buttons.find((button) => button.style.fontWeight === '900')?.dataset.value ?? null
    const rect = column.getBoundingClientRect()
    out[column.dataset.wheelColumn!] = { visible, accepted, left: rect.left, right: rect.right }
  })
  return out
}

export function readHeaders(rootSelector: string) {
  const out: Record<string, number> = {}
  document.querySelectorAll<HTMLElement>(`${rootSelector} [data-wheel-header]`).forEach((el) => {
    const rect = el.getBoundingClientRect()
    out[el.dataset.wheelHeader!] = rect.left + rect.width / 2
  })
  return out
}

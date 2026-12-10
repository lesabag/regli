import { useEffect, type RefObject } from 'react'

/**
 * Publishes how much of the map a bottom sheet covers as `--regli-map-bottom-inset` on the
 * map area, so MapView keeps its attribution (OpenStreetMap / CARTO) and map notices
 * visible just above the sheet. Written straight to the DOM (no React state), so sheet
 * drags and snap transitions do not re-render the screen.
 */
export function useMapSheetInset(
  mapAreaRef: RefObject<HTMLElement | null>,
  sheetRef: RefObject<HTMLElement | null>,
) {
  useEffect(() => {
    const mapArea = mapAreaRef.current
    const sheet = sheetRef.current
    if (!mapArea || !sheet || typeof ResizeObserver === 'undefined') return
    const update = () => {
      const covered = mapArea.getBoundingClientRect().bottom - sheet.getBoundingClientRect().top
      mapArea.style.setProperty('--regli-map-bottom-inset', `${Math.max(0, Math.round(covered))}px`)
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(sheet)
    observer.observe(mapArea)
    return () => observer.disconnect()
  }, [mapAreaRef, sheetRef])
}

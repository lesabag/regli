// Renders the REAL SearchingSheet and records the props ClientDashboard passed (mode, service).
import { useLayoutEffect, type ComponentProps } from 'react'
import RealSearchingSheet from '../../../src/components/SearchingSheet'

type Props = ComponentProps<typeof RealSearchingSheet>
export type SheetRecord = { mode: string | undefined; emptyTitle: unknown; serviceType: unknown }
type SpyWindow = { __sheet?: SheetRecord | null }

export default function SearchingSheetSpy(props: Props) {
  const { mode, emptyTitle, serviceType } = props
  useLayoutEffect(() => {
    ;(window as unknown as SpyWindow).__sheet = { mode, emptyTitle, serviceType }
  }, [mode, emptyTitle, serviceType])
  return (
    <div data-testid="searching-sheet" data-mode={mode}>
      <RealSearchingSheet {...props} />
    </div>
  )
}

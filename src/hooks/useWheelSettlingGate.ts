import { useCallback, useMemo, useRef, useState } from 'react'
import { updateSettlingWheels } from '../utils/wheelPickerCommit'

const NO_WHEELS: ReadonlySet<string> = new Set()

/**
 * Tracks which wheels are still moving: dragging, momentum, snapping, or re-syncing after
 * a clamp. While any wheel is moving, the visible value may differ from the accepted draft,
 * so confirmation must stay disabled. Wheels report through `reportSettling(key, settling)`
 * (see WheelPickerColumn's `onSettlingChange`) and clear themselves on unmount.
 *
 * `isSettling` drives the rendered disabled state. Confirm handlers must also call
 * `isSettlingNow()`: it reflects reports synchronously, before React re-renders, so a tap
 * in the same frame a wheel starts moving is still rejected.
 */
export function useWheelSettlingGate() {
  const [settlingWheels, setSettlingWheels] = useState<ReadonlySet<string>>(NO_WHEELS)
  const settlingNowRef = useRef<ReadonlySet<string>>(NO_WHEELS)
  const reportSettling = useCallback((key: string, settling: boolean) => {
    settlingNowRef.current = updateSettlingWheels(settlingNowRef.current, key, settling)
    setSettlingWheels(settlingNowRef.current)
  }, [])
  const isSettlingNow = useCallback(() => settlingNowRef.current.size > 0, [])
  return useMemo(
    () => ({ isSettling: settlingWheels.size > 0, isSettlingNow, reportSettling }),
    [isSettlingNow, reportSettling, settlingWheels],
  )
}

// Wheel picker styles (moved verbatim from ClientDashboard.tsx). Shared by WheelPickerColumn,
// the scheduled-booking date/time wheels and the recurring-booking time wheels.
import type { CSSProperties } from 'react'

export const WHEEL_ROW_HEIGHT = 24
export const SCHEDULE_WHEEL_ROW_HEIGHT = 44

export const scheduleWheelHeaderRowStyle: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: '1.8fr 0.8fr 0.8fr',
  gap: 10,
  marginBottom: 10,
  paddingInline: 8,
}

export const scheduleWheelHeaderLabelStyle: CSSProperties = {
  fontSize: 11.5,
  lineHeight: 1.2,
  fontWeight: 800,
  color: '#64748B',
  textAlign: 'center',
}

export const scheduleWheelWrapStyle: CSSProperties = {
  position: 'relative',
  height: SCHEDULE_WHEEL_ROW_HEIGHT * 5,
  borderRadius: 24,
  background: 'linear-gradient(180deg, #F8FAFC 0%, #FFFFFF 100%)',
  border: '1px solid rgba(226, 232, 240, 0.95)',
  overflow: 'hidden',
}

export const scheduleWheelColumnsStyle: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: '1.8fr 0.8fr 0.8fr',
  gap: 10,
  height: '100%',
  padding: '0 8px',
}

// Hour | Minute only. Always laid out left-to-right so the time reads "HH:mm" in Hebrew too.
export const repeatWheelHeaderRowStyle: CSSProperties = {
  ...scheduleWheelHeaderRowStyle,
  gridTemplateColumns: '1fr 1fr',
  direction: 'ltr',
}

export const repeatWheelColumnsStyle: CSSProperties = {
  ...scheduleWheelColumnsStyle,
  gridTemplateColumns: '1fr 1fr',
  direction: 'ltr',
}

export const scheduleWheelHighlightStyle: CSSProperties = {
  position: 'absolute',
  left: 8,
  right: 8,
  top: '50%',
  height: SCHEDULE_WHEEL_ROW_HEIGHT,
  transform: 'translateY(-50%)',
  borderRadius: 18,
  background: 'linear-gradient(180deg, rgba(37, 99, 235, 0.1) 0%, rgba(59, 130, 246, 0.14) 100%)',
  border: '1px solid rgba(96, 165, 250, 0.34)',
  boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.9), 0 10px 24px rgba(59, 130, 246, 0.12)',
  pointerEvents: 'none',
}

export const wheelPickerColumnStyle: CSSProperties = {
  position: 'relative',
  height: '100%',
  overflowY: 'auto',
  scrollbarWidth: 'none',
  msOverflowStyle: 'none',
  WebkitOverflowScrolling: 'touch',
  scrollSnapType: 'y mandatory',
}

export const wheelPickerColumnWideStyle: CSSProperties = {
  paddingInline: 4,
}

export const wheelPickerSpacerStyle: CSSProperties = {
  height: WHEEL_ROW_HEIGHT * 2,
  flexShrink: 0,
}

export const wheelPickerOptionStyle: CSSProperties = {
  width: '100%',
  height: WHEEL_ROW_HEIGHT,
  border: 'none',
  background: 'transparent',
  padding: '0 8px',
  fontSize: 14,
  lineHeight: 1,
  cursor: 'pointer',
  fontFamily: 'inherit',
  transition: 'opacity 120ms ease, transform 120ms ease, color 120ms ease',
  scrollSnapAlign: 'center',
  whiteSpace: 'nowrap',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
}

export const scheduleWheelPickerOptionStyle: CSSProperties = {
  padding: '0 12px',
  fontSize: 17,
  letterSpacing: '-0.02em',
}

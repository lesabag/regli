// MapView stand-in (no WebGL / network tiles); irrelevant to the card decision.
export default function MapViewStub() {
  return <div data-testid="map-stub" style={{ width: '100%', height: 300 }} />
}

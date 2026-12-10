// CARTO basemap tiles (OpenStreetMap data). CARTO requires an API key on every tile
// request (`?key=`); without it the tile server returns an "API KEY REQUIRED" image.
//
// The key comes from VITE_CARTO_API_KEY. Like every VITE_* variable it is inlined into
// the public frontend bundle at build time, so it must be a public, domain-restricted
// basemaps key — never a secret.

export type CartoBasemapStyle = 'voyager' | 'light_all'

const STYLE_PATHS: Record<CartoBasemapStyle, string> = {
  voyager: 'rastertiles/voyager',
  light_all: 'light_all',
}

export const CARTO_ATTRIBUTION =
  '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors &copy; <a href="https://carto.com/">CARTO</a>'
export const CARTO_SUBDOMAINS = 'abcd'
export const CARTO_MAX_ZOOM = 20

/** Leaflet tile URL template for a CARTO style, or null when no API key is configured. */
export function buildCartoTileUrl(style: CartoBasemapStyle, apiKey: string | null | undefined): string | null {
  const key = typeof apiKey === 'string' ? apiKey.trim() : ''
  if (!key) return null
  return `https://{s}.basemaps.cartocdn.com/${STYLE_PATHS[style]}/{z}/{x}/{y}{r}.png?key=${encodeURIComponent(key)}`
}

let warnedMissingKey = false

/** Tile URL using the build-time VITE_CARTO_API_KEY; null (warned once) when it is missing. */
export function getCartoTileUrl(style: CartoBasemapStyle): string | null {
  const url = buildCartoTileUrl(style, import.meta.env?.VITE_CARTO_API_KEY as string | undefined)
  if (!url && !warnedMissingKey) {
    warnedMissingKey = true
    console.warn('[map] VITE_CARTO_API_KEY is not set; basemap tiles are disabled (markers and routes still render)')
  }
  return url
}

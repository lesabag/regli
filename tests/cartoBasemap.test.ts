import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import {
  buildCartoTileUrl,
  CARTO_ATTRIBUTION,
  CARTO_MAX_ZOOM,
  CARTO_SUBDOMAINS,
  getCartoTileUrl,
} from '../src/utils/cartoBasemap.ts'

const ROOT = path.resolve(import.meta.dirname, '..')
const FAKE_KEY = 'synthetic-test-key'

test('CARTO tile URLs carry the API key for both map styles', () => {
  assert.equal(
    buildCartoTileUrl('light_all', FAKE_KEY),
    `https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png?key=${FAKE_KEY}`,
  )
  assert.equal(
    buildCartoTileUrl('voyager', FAKE_KEY),
    `https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png?key=${FAKE_KEY}`,
  )
})

test('the key is trimmed and URL-encoded (cannot break the Leaflet template)', () => {
  assert.equal(buildCartoTileUrl('light_all', '  a b&c{d}  '), 'https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png?key=a%20b%26c%7Bd%7D')
})

test('a missing or blank key yields no tile URL instead of a keyless request', () => {
  for (const key of [undefined, null, '', '   ']) {
    assert.equal(buildCartoTileUrl('light_all', key), null)
    assert.equal(buildCartoTileUrl('voyager', key), null)
  }
})

test('without a build-time key, getCartoTileUrl returns null and warns once', (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  assert.equal(getCartoTileUrl('light_all'), null)
  assert.equal(getCartoTileUrl('voyager'), null)
  assert.equal(warn.mock.callCount(), 1)
})

test('map style, zoom and OpenStreetMap + CARTO attribution are preserved', () => {
  assert.equal(CARTO_SUBDOMAINS, 'abcd')
  assert.equal(CARTO_MAX_ZOOM, 20)
  assert.match(CARTO_ATTRIBUTION, /href="https:\/\/www\.openstreetmap\.org\/copyright">OpenStreetMap<\/a> contributors/)
  assert.match(CARTO_ATTRIBUTION, /href="https:\/\/carto\.com\/">CARTO<\/a>/)
})

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name)
    return statSync(full).isDirectory() ? sourceFiles(full) : /\.(ts|tsx|js|jsx|html|css)$/.test(name) ? [full] : []
  })
}

test('every CARTO basemap URL in the app goes through the shared utility', () => {
  const offenders = [...sourceFiles(path.join(ROOT, 'src')), path.join(ROOT, 'index.html')]
    .filter((file) => !file.endsWith(path.join('utils', 'cartoBasemap.ts')))
    .filter((file) => /basemaps\.cartocdn\.com/.test(readFileSync(file, 'utf8')))
    .map((file) => path.relative(ROOT, file))
  assert.deepEqual(offenders, [])
})

test('MapView renders the CARTO layer from the utility, with attribution, only when a URL exists', () => {
  const src = readFileSync(path.join(ROOT, 'src', 'components', 'MapView.tsx'), 'utf8')
  assert.match(src, /getCartoTileUrl\(isSearchingMapMode \? 'voyager' : 'light_all'\)/)
  assert.match(src, /\{tileUrl \? \(\s*<TileLayer\s+url=\{tileUrl\}\s+attribution=\{CARTO_ATTRIBUTION\}/)
})

test('the missing-key map notice is localized (EN / HE)', async () => {
  const { default: i18n } = await import('../src/i18n.ts')
  assert.equal(i18n.getFixedT('en')('map.unavailable'), 'Map temporarily unavailable')
  assert.equal(i18n.getFixedT('he')('map.unavailable'), 'המפה אינה זמינה כרגע')
})

test('MapView shows the non-blocking notice only when no tile URL exists', () => {
  const src = readFileSync(path.join(ROOT, 'src', 'components', 'MapView.tsx'), 'utf8')
  assert.match(src, /\{tileUrl \? null : \(\s*<div className="regli-map-unavailable" role="status">\s*\{t\('map\.unavailable'\)\}/)
  const css = /\.regli-map-unavailable \{([^}]*)\}/.exec(src)?.[1] ?? ''
  assert.match(css, /pointer-events: none/)
  assert.match(css, /bottom: calc\(var\(--regli-map-bottom-inset, 0px\)/)
})

test('attribution is lifted above the bottom sheet, wraps, and keeps LTR order in RTL pages', () => {
  const src = readFileSync(path.join(ROOT, 'src', 'components', 'MapView.tsx'), 'utf8')
  assert.match(src, /className="regli-map-shell"/)
  assert.match(src, /\.regli-map-shell \.leaflet-bottom \{\s*bottom: var\(--regli-map-bottom-inset, 0px\);/)
  const css = /\.regli-map-shell \.leaflet-control-attribution \{([^}]*)\}/.exec(src)?.[1] ?? ''
  for (const rule of [/white-space: normal/, /max-width: calc\(100vw - 16px\)/, /direction: ltr/, /unicode-bidi: isolate/]) {
    assert.match(css, rule)
  }
  const dashboard = readFileSync(path.join(ROOT, 'src', 'screens', 'ClientDashboard.tsx'), 'utf8')
  assert.match(dashboard, /useMapSheetInset\(mapAreaRef, sheetRef\)/)
  assert.match(dashboard, /<div ref=\{mapAreaRef\} style=\{\{ \.\.\.mapContainerBaseStyle, \.\.\.currentMapStyle \}\}>/)
})

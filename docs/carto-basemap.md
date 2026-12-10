# CARTO basemap API key

The client map (`src/components/MapView.tsx`) uses CARTO raster basemaps with OpenStreetMap
data:
- `light_all` for idle and tracking;
- `rastertiles/voyager` for searching.

CARTO now requires an API key on every tile request. Without it, the tile server returns an
"API KEY REQUIRED" image. The provider app has no basemap.

All tile URLs come from `src/utils/cartoBasemap.ts`, which appends
`?key=<VITE_CARTO_API_KEY>`. `tests/cartoBasemap.test.ts` fails if a CARTO URL appears
anywhere else in `src/`.

## The key is public

`VITE_*` variables are inlined into the JavaScript bundle at build time. Anyone can read
them in the browser or in the iOS app bundle. Use a public basemaps key, and restrict it in
the CARTO dashboard to the origins below if CARTO supports that for your key. Never put a
secret CARTO token in `VITE_CARTO_API_KEY`.

## Configuration

| Where | What |
|---|---|
| Local dev / local builds | `VITE_CARTO_API_KEY=...` in `.env.local` (ignored by Git). `.env.example` has an empty placeholder. |
| Vercel (web) | Project → Settings → Environment Variables: add `VITE_CARTO_API_KEY` for Production (and Preview if previews should show tiles). Then trigger a new deployment; the value is only read at build time. |
| Capacitor iOS | The web bundle is built into the app (`webDir: 'dist'`). Run `npm run build` with the key available (e.g. `.env.local` on the build machine), then `npx cap sync ios`, then ship a new TestFlight/App Store build. Installed builds keep the old bundle and show no tiles until updated. |

If CARTO origin restrictions are enabled, allow:
- the production web origin (`https://regli.vercel.app` and any custom domain);
- Vercel preview origins, if needed;
- the Capacitor iOS origin `capacitor://localhost`;
- the local development address `http://localhost:3000`.

## Missing key

`MapView` renders no tile layer and logs one console warning. The map shows a neutral
background with a subtle, non-blocking notice (`map.unavailable` in `src/i18n.ts`):
- EN: "Map temporarily unavailable"
- HE: "המפה אינה זמינה כרגע"

Markers, the route, tracking and recenter keep working. The map never sends keyless
requests that would show the "API KEY REQUIRED" image.

## Attribution

The OpenStreetMap and CARTO attribution is shown whenever tiles are displayed.
- The client dashboard's bottom sheet overlays the map. `useMapSheetInset`
  (`src/hooks/useMapSheetInset.ts`) publishes the covered height as
  `--regli-map-bottom-inset`, and `MapView` lifts Leaflet's bottom controls (the
  attribution) and the missing-key notice above the sheet. It writes the value directly to
  the DOM with no React state, so dragging the sheet does not re-render the screen.
- The attribution wraps instead of overflowing, and is always rendered left-to-right so
  Hebrew (RTL) pages do not reorder the credits.
- Verified at 320, 375, 390 and 430 px in English and Hebrew: the full text
  "Leaflet | © OpenStreetMap contributors © CARTO" is visible and unclipped above the
  sheet.

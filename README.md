# Field Measure

Mobile-first web app (PWA) to measure distances, parcels and objects by GPS, map taps, typed coordinates or tape (distance + bearing). Exports GeoJSON, KML, Shapefile, DXF and CSV in WGS 84, UTM and Adindan UTM.

- `npm run dev:phone` serves https on your LAN (phones only allow GPS on https).
- `npm test` runs the geometry/CRS/export tests; `npm run build` makes `dist/`.
- Area uses the exact WGS 84 ellipsoid formula; distance uses Vincenty. Phone GPS is about 3–5 m: use an RTK receiver or a tape for survey-grade work.
- Code layout: `src/geo.js`, `src/crs.js`, `src/exporters.js` are UI-free; `src/main.js` is the UI.

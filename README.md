# Field Measure

Mobile-first web app (PWA) to measure distances, parcels and objects by GPS, map taps, typed coordinates or tape (distance + bearing). Exports GeoJSON, KML, Shapefile, DXF and CSV in WGS 84, UTM and Adindan UTM.

- `npm run dev:phone` serves https on your LAN (phones only allow GPS on https).
- `npm test` runs the geometry/CRS/export tests; `npm run build` makes `dist/`.
- Area uses the exact WGS 84 ellipsoid formula; distance uses Vincenty. Phone GPS is about 3–5 m: use an RTK receiver or a tape for survey-grade work.
- Code layout: `src/geo.js`, `src/crs.js`, `src/exporters.js` are UI-free; `src/main.js` is the UI.

## Precision features
- **Accuracy limit** (Settings): a point is only accepted when the GPS reports that accuracy or better; averaging only uses qualifying fixes and reports repeatability.
- **Place on map**: tape-measure a shape (exact distances), then fix one corner (and a direction, or a second corner) with GPS or typed coordinates.
- Distances/offsets are true ground distance on the WGS 84 ellipsoid, not UTM grid distance.
- Satellite imagery depth is looked up per location (Esri tile map); past it, the last real tile is enlarged instead of showing a blank map.
- RTK receivers (Android: mock location) appear as the phone's GPS, so the same flow gives centimetre points.

## Plan coordinates in the wrong place?
- **Import plan coordinates** (Details tab) tries every datum (WGS 84 / Adindan), UTM zone (36–38N) and axis order, drops readings outside Ethiopia, and previews each on the imagery. Pick the one that sits on the parcel.
- **Move whole shape** shifts an imported or drawn shape without changing any side or angle.
- The map shows the imagery capture date and Esri's stated position accuracy (often 5–8 m). Areas and distances come from the coordinates, not the picture.

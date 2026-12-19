import test from 'node:test'
import assert from 'node:assert/strict'
import { unzipSync } from 'fflate'
import { geoArea, geoDistance, planarArea, planarBearing, selfIntersects, summarize, averageFixes } from '../src/geo.js'
import { resolveCrs, toCrs, fromCrs, offsetLonLat, utmZone } from '../src/crs.js'
import { buildExport } from '../src/exporters.js'

const close = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg ?? ''} got ${a}, expected ${b} ±${tol}`)

test('Vincenty: Flinders Peak to Buninyong = 54972.271 m', () => {
  const d = geoDistance([144.42486788888890, -37.95103341666667], [143.92649552777777, -37.65282113888889])
  close(d, 54972.271, 0.01)
})

test('geoArea matches ellipsoid radii for a small cell', () => {
  const lat = 9, dl = 0.001
  const s = Math.sin((lat * Math.PI) / 180)
  const e2 = 0.00669437999014
  const a = 6378137
  const N = a / Math.sqrt(1 - e2 * s * s)
  const M = (a * (1 - e2)) / (1 - e2 * s * s) ** 1.5
  // mid-latitude of the cell is lat + dl/2
  const expected = N * Math.cos(((lat + dl / 2) * Math.PI) / 180) * ((dl * Math.PI) / 180) * M * ((dl * Math.PI) / 180)
  const got = geoArea([[38, lat], [38 + dl, lat], [38 + dl, lat + dl], [38, lat + dl]])
  assert.ok(Math.abs(got / expected - 1) < 1e-4, `${got} vs ${expected}`)
})

test('planar area, bearing, self-intersection', () => {
  assert.equal(planarArea([[0, 0], [10, 0], [10, 5], [0, 5]]), 50)
  close(planarBearing([0, 0], [1, 1]), 45, 1e-9)
  close(planarBearing([0, 0], [-1, 0]), 270, 1e-9)
  assert.equal(selfIntersects([[0, 0], [10, 10], [10, 0], [0, 10]]), true)
  assert.equal(selfIntersects([[0, 0], [10, 0], [10, 10], [0, 10]]), false)
})

test('summarize: local square', () => {
  const s = summarize({ kind: 'local', mode: 'area', pts: [[0, 0], [4, 0], [4, 3], [0, 3]] })
  assert.equal(s.area, 12)
  assert.equal(s.perimeter, 14)
  assert.deepEqual(s.legs, [4, 3, 4, 3])
  const line = summarize({ kind: 'local', mode: 'line', pts: [[0, 0], [3, 4]] })
  assert.equal(line.length, 5)
  assert.equal(line.area, null)
})

test('CRS: UTM roundtrip, zone pick, central meridian', () => {
  assert.equal(utmZone(38.7), 37)
  const utm = resolveCrs('UTM', [38.7, 9])
  assert.equal(utm.id, 'EPSG:32637')
  const [e, n] = toCrs(resolveCrs('EPSG:32637'), [39, 0])
  close(e, 500000, 1e-3); close(n, 0, 1e-3)
  const p = [38.123456, 8.654321]
  const back = fromCrs(utm, toCrs(utm, p))
  close(back[0], p[0], 1e-9); close(back[1], p[1], 1e-9)
  assert.equal(resolveCrs('UTM', [30, -10]).id, 'EPSG:32736')
})

test('Adindan coordinates differ from WGS 84 by the ~200 m datum shift, and round-trip exactly', () => {
  const w = toCrs(resolveCrs('EPSG:32637'), [38.7, 9]), a = toCrs(resolveCrs('EPSG:20137'), [38.7, 9])
  const d = Math.hypot(w[0] - a[0], w[1] - a[1])
  assert.ok(d > 100 && d < 400, `shift ${d}`)
  const back = fromCrs(resolveCrs('EPSG:20137'), a)
  close(back[0], 38.7, 1e-9); close(back[1], 9, 1e-9)
})

test('offsetLonLat moves ~ the requested metres', () => {
  const p = offsetLonLat([38.7, 9], 100, 0)
  close(geoDistance([38.7, 9], p), 100, 0.15) // grid vs ground scale < 0.1%
})

test('averageFixes drops outliers and weights by accuracy', () => {
  const r = averageFixes([
    { lon: 38.0, lat: 9.0, acc: 3 }, { lon: 38.00001, lat: 9.00001, acc: 3 },
    { lon: 38.0001, lat: 9.0001, acc: 40 }, // far worse than median: dropped
  ])
  assert.equal(r.used, 2); assert.equal(r.total, 3)
  close(r.lonlat[0], 38.000005, 1e-9)
  assert.equal(averageFixes([]), null)
})

const sample = { name: 'Plot A, "north"', kind: 'geo', mode: 'area', acc: [3, 4, 2, 5],
  pts: [[38.7, 9.0], [38.701, 9.0], [38.701, 9.001], [38.7, 9.001]] }
const sampleSum = summarize(sample)
const crs = resolveCrs('UTM', sample.pts[0])

test('GeoJSON: closed counter-clockwise polygon + point features', () => {
  const g = JSON.parse(buildExport('geojson', sample, sampleSum, crs).data)
  const ring = g.features[0].geometry.coordinates[0]
  assert.deepEqual(ring[0], ring[ring.length - 1])
  assert.equal(ring.length, 5)
  const signed = ring.reduce((s, p, i) => (i ? s + (ring[i - 1][0] * p[1] - p[0] * ring[i - 1][1]) : s), 0)
  assert.ok(signed > 0, 'exterior ring must be counter-clockwise')
  assert.equal(g.features.length, 5)
  assert.ok(g.features[0].properties.area_m2 > 10000)
})

test('KML escapes names; CSV quotes them', () => {
  const k = buildExport('kml', sample, sampleSum, crs).data
  assert.ok(k.includes('Plot A, &quot;north&quot;'))
  const c = buildExport('csv', sample, sampleSum, crs).data.split('\r\n')
  assert.ok(c[1].startsWith('"Plot A, ""north""",1,'))
})

test('DXF has closed polyline, vertices and EOF', () => {
  const d = buildExport('dxf', sample, sampleSum, crs).data
  assert.equal((d.match(/\nVERTEX\n/g) || []).length, 4)
  assert.ok(d.includes('\n70\n1\n'))
  assert.ok(d.trimEnd().endsWith('EOF'))
})

test('Shapefile zip: valid headers, lengths, clockwise ring, prj', () => {
  const zip = unzipSync(buildExport('shp', sample, sampleSum, crs).data)
  assert.deepEqual(Object.keys(zip).sort(), ['Plot_A_north.dbf', 'Plot_A_north.prj', 'Plot_A_north.shp', 'Plot_A_north.shx'])
  const shp = zip['Plot_A_north.shp']
  const v = new DataView(shp.buffer, shp.byteOffset, shp.byteLength)
  assert.equal(v.getInt32(0, false), 9994)
  assert.equal(v.getInt32(24, false) * 2, shp.length)
  assert.equal(v.getInt32(32, true), 5)
  assert.equal(v.getInt32(108 + 36 + 4, true), 5) // numPoints: 4 vertices + closing point
  const shx = zip['Plot_A_north.shx']
  assert.equal(new DataView(shx.buffer, shx.byteOffset).getInt32(24, false) * 2, shx.length)
  const pts = []
  for (let i = 0; i < 5; i++) pts.push([v.getFloat64(108 + 4 + 32 + 4 + 4 + 4 + 16 * i, true), v.getFloat64(108 + 4 + 32 + 4 + 4 + 4 + 16 * i + 8, true)])
  assert.deepEqual(pts[0], pts[4])
  const signed = pts.reduce((s, p, i) => (i ? s + (pts[i - 1][0] * p[1] - p[0] * pts[i - 1][1]) : s), 0)
  assert.ok(signed < 0, 'shapefile exterior ring must be clockwise')
  const dbf = zip['Plot_A_north.dbf']
  const dv = new DataView(dbf.buffer, dbf.byteOffset)
  assert.equal(dbf.length, dv.getUint16(8, true) + dv.getUint16(10, true) + 1)
  assert.ok(new TextDecoder().decode(zip['Plot_A_north.prj']).startsWith('PROJCS["WGS_1984_UTM_Zone_37N"'))
})

test('Local measurement exports without a projection file', () => {
  const m = { name: 'chair', kind: 'local', mode: 'line', pts: [[0, 0], [0.45, 0]], acc: [null, null] }
  const s = summarize(m)
  const zip = unzipSync(buildExport('shp', m, s, null).data)
  assert.deepEqual(Object.keys(zip).sort(), ['chair.dbf', 'chair.shp', 'chair.shx'])
  assert.ok(buildExport('csv', m, s, null).data.includes('0.450'))
})

import { offsetEN, enuFrom } from '../src/geo.js'
import { placeShape } from '../src/place.js'

test('offsetEN is true ground distance (mm over 100 m, cm over 1 km) and round-trips', () => {
  for (const [lon, lat] of [[38.7, 9], [42.1, 9.3], [36, -3], [39, 60]]) {
    const p100 = offsetEN([lon, lat], 60, 80)
    close(geoDistance([lon, lat], p100), 100, 0.001, `100 m at ${lat}`)
    const p1k = offsetEN([lon, lat], 600, -800)
    close(geoDistance([lon, lat], p1k), 1000, 0.01, `1 km at ${lat}`)
    const [e, n] = enuFrom([lon, lat], offsetEN([lon, lat], 123.456, -78.9))
    close(e, 123.456, 1e-3); close(n, -78.9, 1e-3)
  }
})

test('averageFixes reports repeatability (spread) in metres', () => {
  const base = [38, 9]
  const fixes = [[3, 0], [-3, 0], [0, 4], [0, -4]].map(([e, n]) => ({ lon: offsetEN(base, e, n)[0], lat: offsetEN(base, e, n)[1], acc: 3 }))
  const r = averageFixes(fixes)
  close(r.spread, Math.sqrt((9 + 9 + 16 + 16) / 4), 0.01)
})

test('placeShape: direction rotates the shape, keeps tape distances exact', () => {
  const sq = [[0, 0], [10, 0], [10, 10], [0, 10]] // drawn: side 1->2 runs east (90°)
  const a = [38.76, 9.03]
  const r = placeShape(sq, { index: 0, lonlat: a }, { direction: 0 }) // make side 1->2 run north
  close(r.rotation, 270, 1e-9)
  close(geoDistance(r.pts[0], r.pts[1]), 10, 0.001)
  close(geoDistance(r.pts[1], r.pts[2]), 10, 0.001)
  close(geoDistance(r.pts[0], r.pts[2]), Math.SQRT2 * 10, 0.001)
  const [e, n] = enuFrom(r.pts[0], r.pts[1])
  close(e, 0, 1e-6); close(n, 10, 1e-6)
  assert.deepEqual(r.pts[0].map((v) => +v.toFixed(12)), a.map((v) => +v.toFixed(12)))
})

test('placeShape: a second located corner sets rotation and reports tape/GPS mismatch', () => {
  const sq = [[0, 0], [10, 0], [10, 10], [0, 10]]
  const a = [38.76, 9.03]
  const truth = placeShape(sq, { index: 0, lonlat: a }, { direction: 30 })
  const exact = placeShape(sq, { index: 0, lonlat: a }, { a2: { index: 2, lonlat: truth.pts[2] } })
  exact.pts.forEach((p, i) => { close(p[0], truth.pts[i][0], 1e-9); close(p[1], truth.pts[i][1], 1e-9) })
  close(exact.mismatch, 0, 1e-6)
  // GPS says the diagonal is 5 cm longer than the tape
  const far = offsetEN(a, (Math.SQRT2 * 10 + 0.05) * Math.sin(Math.PI / 6 + Math.PI / 4), (Math.SQRT2 * 10 + 0.05) * Math.cos(Math.PI / 6 + Math.PI / 4))
  const off = placeShape(sq, { index: 0, lonlat: a }, { a2: { index: 2, lonlat: far } })
  close(off.mismatch, 0.05, 0.002)
  assert.throws(() => placeShape(sq, { index: 1, lonlat: a }, { a2: { index: 1, lonlat: a } }))
})

import { reliability } from '../src/geo.js'
test('reliability: GPS error vs the size being measured', () => {
  const room = summarize({ kind: 'local', mode: 'area', pts: [[0, 0], [4, 0], [4, 3], [0, 3]] })
  assert.equal(reliability(room, 15).level, 'poor') // a 4x3 m room with indoor GPS
  const plot = summarize({ kind: 'local', mode: 'area', pts: [[0, 0], [100, 0], [100, 50], [0, 50]] })
  assert.equal(reliability(plot, 3.5).level, 'rough')
  const big = summarize({ kind: 'local', mode: 'area', pts: [[0, 0], [1000, 0], [1000, 1000], [0, 1000]] })
  assert.equal(reliability(big, 0.02).level, 'ok')
  assert.equal(reliability(room, null).level, 'ok') // tape/typed points carry no GPS error
  const line = summarize({ kind: 'local', mode: 'line', pts: [[0, 0], [2, 0]] })
  assert.equal(reliability(line, 5).level, 'poor')
})

import { parseCoordinates, findCandidates, inEthiopia } from '../src/detect.js'

test('parseCoordinates: ids, elevations, separators, DMS, bad lines', () => {
  const r = parseCoordinates('P1  473527.12  997970.55\nP2, 473540.00, 997985.50, 2380.4\n\n3\t473560.1\t997990.2\nhello')
  assert.equal(r.rows.length, 3)
  assert.deepEqual([r.rows[0].a, r.rows[0].b], [473527.12, 997970.55])
  assert.deepEqual([r.rows[1].a, r.rows[1].b], [473540, 997985.5]) // elevation ignored
  assert.deepEqual([r.rows[2].a, r.rows[2].b], [473560.1, 997990.2]) // id ignored
  assert.equal(r.bad.length, 1)
  const d = parseCoordinates(`9°01'48.0"N 38°45'36.0"E`).rows[0]
  close(d.a, 9.03, 1e-9); close(d.b, 38.76, 1e-9)
  const e = parseCoordinates(`38°45'36"E 9°01'48"N`).rows[0] // letters decide lat vs lon
  close(e.a, 9.03, 1e-9); close(e.b, 38.76, 1e-9)
  const g = parseCoordinates('A 9.0301 38.7601\nB 9.0302 38.7603').rows
  assert.deepEqual([g[0].a, g[0].b], [9.0301, 38.7601])
})

test('findCandidates: right system wins near the reference; wrong datum/zone are far away', () => {
  const truth = [[38.76, 9.03], [38.7603, 9.03], [38.7603, 9.0303], [38.76, 9.0303]]
  const adin = resolveCrs('EPSG:20137')
  const text = truth.map((p, i) => { const [e, n] = toCrs(adin, p); return `P${i + 1} ${e.toFixed(3)} ${n.toFixed(3)}` }).join('\n')
  const { rows } = parseCoordinates(text)
  // A rough reference (city centre, ~1 km away) cannot separate datums that differ by ~230 m...
  const rough = findCandidates(rows, [38.75, 9.03])
  const wgs = rough.find((x) => x.label === 'WGS 84 / UTM 37N')
  close(geoDistance(wgs.pts[0], truth[0]), 228, 15)
  // ...but it does rule out the wrong zone (~660 km) completely
  const z38 = rough.find((x) => x.label === 'Adindan / UTM 38N')
  if (z38) assert.ok(z38.dist > 500000)
  assert.ok(rough.slice(0, 2).every((x) => x.dist < 5000))
  // a precise reference (the parcel's real position) picks the right datum
  const exact = findCandidates(rows, [38.76015, 9.03015])
  assert.equal(exact[0].label, 'Adindan / UTM 37N')
  close(geoDistance(exact[0].pts[0], truth[0]), 0, 0.01)
  assert.ok(exact.every((x) => x.pts.every(inEthiopia)))
})

test('findCandidates: lat/long order and nonsense input', () => {
  const swapped = findCandidates(parseCoordinates('38.76 9.03\n38.7601 9.0301').rows, [38.75, 9.03])
  assert.equal(swapped[0].label, 'WGS 84 longitude, latitude (swapped)')
  const normal = findCandidates(parseCoordinates('9.03 38.76\n9.0301 38.7601').rows, [38.75, 9.03])
  assert.equal(normal[0].label, 'WGS 84 latitude, longitude (decimal degrees)')
  assert.equal(findCandidates(parseCoordinates('1 2\n3 4').rows).length, 0) // 1,2 N is in the Gulf of Guinea, not Ethiopia
})

import { parseLocation, asLocalPlan, isShortMapsLink } from '../src/detect.js'

test('parser: thousands separators, hemisphere letters, local grids', () => {
  const r = parseCoordinates('P1 1,030,206.70 183,485.10\n9.3100° N, 42.1200° E\n42.12°E 9.31°N').rows
  assert.deepEqual([r[0].a, r[0].b], [1030206.7, 183485.1]) // northing-first is kept; findCandidates tries both orders
  assert.deepEqual([r[1].a, r[1].b, r[2].a, r[2].b], [9.31, 42.12, 9.31, 42.12])
  const local = asLocalPlan(parseCoordinates('A 1000 2000\nB 1030 2000\nC 1030 2020').rows)
  assert.deepEqual(local, [[0, 0], [30, 0], [30, 20]])
})

test('parseLocation: Google Maps links and pasted coordinates', () => {
  const want = { lat: 9.31, lon: 42.12 }
  assert.deepEqual(parseLocation('https://www.google.com/maps/place/X/@9.3118,42.118,17z/data=!3d9.31!4d42.12'), want) // pin beats view centre
  assert.deepEqual(parseLocation('https://www.google.com/maps?q=9.31,42.12'), want)
  assert.deepEqual(parseLocation('9.31, 42.12'), want)
  assert.deepEqual(parseLocation(`9°18'36"N 42°07'12"E`), { lat: 9.31, lon: 42.12 })
  assert.equal(parseLocation('Harar'), null)
  assert.equal(parseLocation('183485.10, 1030206.70'), null) // projected, not lat/long
  assert.ok(isShortMapsLink('https://maps.app.goo.gl/abc'))
})

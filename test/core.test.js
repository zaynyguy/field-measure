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

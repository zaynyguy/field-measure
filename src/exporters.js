import { zipSync } from 'fflate'
import { toCrs } from './crs.js'
import { openRing } from './geo.js'

// m = { name, kind: 'geo'|'local', mode: 'area'|'line', pts: [[x,y]...], acc: [n|null...] }
// s = summarize(m) result. crs = resolved CRS (ignored for local measurements).

export const FORMATS = {
  geo: [
    { id: 'geojson', label: 'GeoJSON (.geojson)' },
    { id: 'kml', label: 'KML, Google Earth (.kml)' },
    { id: 'shp', label: 'Shapefile, zipped (.zip)' },
    { id: 'dxf', label: 'DXF, AutoCAD (.dxf)' },
    { id: 'csv', label: 'CSV points (.csv)' },
  ],
  local: [
    { id: 'dxf', label: 'DXF, AutoCAD (.dxf)' },
    { id: 'shp', label: 'Shapefile, zipped (.zip)' },
    { id: 'csv', label: 'CSV points (.csv)' },
  ],
}

const slug = (s) => (s || 'measurement').trim().replace(/[^\w\-]+/g, '_').replace(/^_+|_+$/g, '') || 'measurement'
const xml = (s) => String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]))
const signedArea = (r) => r.reduce((s, p, i) => { const q = r[(i + 1) % r.length]; return s + (p[0] * q[1] - q[0] * p[1]) }, 0) / 2
const orient = (ring, clockwise) => ((signedArea(ring) < 0) === clockwise ? ring : ring.slice().reverse())

// Points in the file's own coordinate system (CRS for located data, metres for local).
const filePoints = (m, crs) => (m.kind === 'geo' ? m.pts.map((p) => toCrs(crs, p)) : m.pts)

export function buildExport(format, m, s, crs) {
  const base = slug(m.name)
  const isArea = s.closed
  switch (format) {
    case 'geojson': return { filename: `${base}.geojson`, mime: 'application/geo+json', data: geojson(m, s, isArea) }
    case 'kml': return { filename: `${base}.kml`, mime: 'application/vnd.google-earth.kml+xml', data: kml(m, s, isArea) }
    case 'csv': return { filename: `${base}.csv`, mime: 'text/csv', data: csv(m, crs) }
    case 'dxf': return { filename: `${base}.dxf`, mime: 'image/vnd.dxf', data: dxf(m, s, crs) }
    case 'shp': return { filename: `${base}.zip`, mime: 'application/zip', data: shapefile(m, s, crs, base) }
    default: throw new Error(`Unknown format: ${format}`)
  }
}

function geojson(m, s, isArea) {
  const props = { name: m.name, area_m2: s.area, length_m: s.length, perimeter_m: s.perimeter }
  const coords = m.pts.map((p) => p.slice())
  // RFC 7946: exterior ring counter-clockwise.
  const ccw = orient(coords, false)
  const geometry = isArea
    ? { type: 'Polygon', coordinates: [[...ccw, ccw[0]]] }
    : { type: 'LineString', coordinates: coords }
  const points = m.pts.map((p, i) => ({
    type: 'Feature',
    properties: { name: `${m.name} #${i + 1}`, index: i + 1, accuracy_m: m.acc?.[i] ?? null },
    geometry: { type: 'Point', coordinates: p },
  }))
  return JSON.stringify({ type: 'FeatureCollection', features: [{ type: 'Feature', properties: props, geometry }, ...points] }, null, 2)
}

function kml(m, s, isArea) {
  const c = (pts) => pts.map((p) => `${p[0]},${p[1]},0`).join(' ')
  const shape = isArea
    ? `<Polygon><outerBoundaryIs><LinearRing><coordinates>${c([...m.pts, m.pts[0]])}</coordinates></LinearRing></outerBoundaryIs></Polygon>`
    : `<LineString><coordinates>${c(m.pts)}</coordinates></LineString>`
  const desc = isArea ? `Area ${s.area.toFixed(2)} m2, perimeter ${s.perimeter.toFixed(2)} m` : `Length ${s.length.toFixed(2)} m`
  const pins = m.pts.map((p, i) => `<Placemark><name>${i + 1}</name><Point><coordinates>${p[0]},${p[1]},0</coordinates></Point></Placemark>`).join('')
  return `<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>${xml(m.name)}</name>` +
    `<Placemark><name>${xml(m.name)}</name><description>${xml(desc)}</description>${shape}</Placemark>${pins}</Document></kml>\n`
}

function csv(m, crs) {
  const fp = filePoints(m, crs)
  if (m.kind === 'local') {
    return ['name,index,x_m,y_m', ...fp.map((p, i) => `${csvCell(m.name)},${i + 1},${p[0].toFixed(3)},${p[1].toFixed(3)}`)].join('\r\n') + '\r\n'
  }
  const head = `name,index,longitude,latitude,x,y,crs,accuracy_m`
  const rows = fp.map((p, i) => [csvCell(m.name), i + 1, m.pts[i][0].toFixed(8), m.pts[i][1].toFixed(8),
    p[0].toFixed(crs.geographic ? 8 : 3), p[1].toFixed(crs.geographic ? 8 : 3), crs.label, m.acc?.[i] != null ? m.acc[i].toFixed(1) : ''].join(','))
  return [head, ...rows].join('\r\n') + '\r\n'
}
const csvCell = (v) => (/[",\r\n]/.test(v) ? `"${String(v).replace(/"/g, '""')}"` : v)

// DXF R12 (ASCII): POLYLINE + POINTs + one TEXT. Opens in AutoCAD, QGIS, LibreCAD, etc.
function dxf(m, s, crs) {
  const fp = filePoints(m, crs)
  const g = (code, v) => `${code}\n${v}\n`
  let out = g(0, 'SECTION') + g(2, 'ENTITIES')
  out += g(0, 'POLYLINE') + g(8, 'MEASURE') + g(66, 1) + g(70, s.closed ? 1 : 0)
  for (const p of fp) out += g(0, 'VERTEX') + g(8, 'MEASURE') + g(10, p[0]) + g(20, p[1]) + g(30, 0)
  out += g(0, 'SEQEND') + g(8, 'MEASURE')
  for (const p of fp) out += g(0, 'POINT') + g(8, 'VERTICES') + g(10, p[0]) + g(20, p[1]) + g(30, 0)
  const cx = fp.reduce((a, p) => a + p[0], 0) / fp.length
  const cy = fp.reduce((a, p) => a + p[1], 0) / fp.length
  const label = s.closed ? `${m.name}: ${s.area.toFixed(2)} m2` : `${m.name}: ${s.length.toFixed(2)} m`
  const height = Math.max(0.3, Math.sqrt(s.area ?? s.length) / 25) || 1
  out += g(0, 'TEXT') + g(8, 'LABELS') + g(10, cx) + g(20, cy) + g(30, 0) + g(40, height.toFixed(3)) + g(1, label.replace(/[\r\n]/g, ' '))
  out += g(0, 'ENDSEC') + g(0, 'EOF')
  return out
}

// ---- Shapefile (one record) ----
function shapefile(m, s, crs, base) {
  const fp = filePoints(m, crs)
  const isArea = s.closed
  const cw = isArea ? orient(openRing(fp), true) : fp // shapefile exterior rings are clockwise
  const pts = isArea ? [...cw, cw[0]] : cw
  const shp = shpFiles(pts, isArea ? 5 : 3)
  const dbf = dbfFile([
    ['NAME', 'C', 50, 0, m.name.slice(0, 50)],
    ['AREA_M2', 'N', 18, 3, isArea ? s.area : null],
    ['LENGTH_M', 'N', 18, 3, s.length],
  ])
  const files = { [`${base}.shp`]: shp.shp, [`${base}.shx`]: shp.shx, [`${base}.dbf`]: dbf }
  if (m.kind === 'geo') files[`${base}.prj`] = new TextEncoder().encode(crs.wkt)
  return zipSync(files)
}

function shpFiles(pts, type) {
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1])
  const box = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
  const contentBytes = 4 + 32 + 4 + 4 + 4 + 16 * pts.length // type, box, numParts, numPoints, 1 part, points
  const shpLen = 100 + 8 + contentBytes
  const shp = new DataView(new ArrayBuffer(shpLen))
  const shx = new DataView(new ArrayBuffer(100 + 8))
  for (const [v, len] of [[shp, shpLen], [shx, 108]]) {
    v.setInt32(0, 9994, false)
    v.setInt32(24, len / 2, false)
    v.setInt32(28, 1000, true)
    v.setInt32(32, type, true)
    box.forEach((b, i) => v.setFloat64(36 + 8 * i, b, true))
  }
  shp.setInt32(100, 1, false)
  shp.setInt32(104, contentBytes / 2, false)
  let o = 108
  shp.setInt32(o, type, true); o += 4
  box.forEach((b) => { shp.setFloat64(o, b, true); o += 8 })
  shp.setInt32(o, 1, true); o += 4
  shp.setInt32(o, pts.length, true); o += 4
  shp.setInt32(o, 0, true); o += 4
  for (const [x, y] of pts) { shp.setFloat64(o, x, true); shp.setFloat64(o + 8, y, true); o += 16 }
  shx.setInt32(100, 50, false) // offset of record 1 = 100 bytes = 50 words
  shx.setInt32(104, contentBytes / 2, false)
  return { shp: new Uint8Array(shp.buffer), shx: new Uint8Array(shx.buffer) }
}

function dbfFile(fields) {
  const enc = new TextEncoder()
  const recLen = 1 + fields.reduce((n, f) => n + f[2], 0)
  const headLen = 32 + 32 * fields.length + 1
  const buf = new Uint8Array(headLen + recLen + 1)
  const v = new DataView(buf.buffer)
  const d = new Date()
  buf[0] = 0x03
  buf[1] = d.getFullYear() - 1900; buf[2] = d.getMonth() + 1; buf[3] = d.getDate()
  v.setUint32(4, 1, true)
  v.setUint16(8, headLen, true)
  v.setUint16(10, recLen, true)
  fields.forEach(([name, type, len, dec], i) => {
    const o = 32 + 32 * i
    buf.set(enc.encode(name), o)
    buf[o + 11] = type.charCodeAt(0)
    buf[o + 16] = len
    buf[o + 17] = dec
  })
  buf[headLen - 1] = 0x0d
  let o = headLen
  buf[o++] = 0x20
  for (const [, type, len, dec, val] of fields) {
    let text = type === 'N' ? (val == null ? '' : val.toFixed(dec)) : String(val ?? '')
    const bytes = enc.encode(text).slice(0, len)
    const cell = new Uint8Array(len).fill(0x20)
    cell.set(bytes, type === 'N' ? len - bytes.length : 0)
    buf.set(cell, o)
    o += len
  }
  buf[o] = 0x1a
  return buf
}

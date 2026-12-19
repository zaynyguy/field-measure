import { resolveCrs, fromCrs } from './crs.js'
import { geoDistance } from './geo.js'

// Work out where a plan's coordinates really are. Plans rarely say which system they use, so
// try every plausible one (datum x UTM zone x axis order) and keep those that land inside
// Ethiopia; the caller then ranks them by distance from where the parcel is known to be.

export const ETHIOPIA = { lon: [32.5, 48.5], lat: [3.0, 15.6] }
export const inEthiopia = ([lon, lat]) => lon >= ETHIOPIA.lon[0] && lon <= ETHIOPIA.lon[1] && lat >= ETHIOPIA.lat[0] && lat <= ETHIOPIA.lat[1]

export const CITIES = [
  ['Addis Ababa', 38.75, 9.03], ['Harar', 42.12, 9.31], ['Dire Dawa', 41.86, 9.59], ['Jijiga', 42.8, 9.35],
  ['Adama', 39.27, 8.54], ['Hawassa', 38.48, 7.06], ['Bahir Dar', 37.39, 11.59], ['Gondar', 37.47, 12.6],
  ['Mekelle', 39.47, 13.5], ['Jimma', 36.83, 7.67], ['Semera', 41.01, 11.79], ['Gambela', 34.59, 8.25],
]

// "9°18'36.2"N 42°07'12"E" -> decimal degrees. Letters N/S/E/W decide which value is which.
const DMS = /(\d{1,3})\s*[°ºd]\s*(\d{1,2})\s*['′’m]\s*(\d{1,2}(?:\.\d+)?)\s*(?:["″”s]|'')?\s*([NSEWnsew])?/g

// One point per line. Accepts "E N", "P1 E N", "P1, E, N, elevation", "lat lon", DMS, tabs/commas/semicolons.
export function parseCoordinates(text) {
  const rows = [], bad = []
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    const dms = [...line.matchAll(DMS)]
    if (dms.length >= 2) {
      const v = dms.slice(0, 2).map((m) => {
        const hemi = (m[4] || '').toUpperCase()
        return { hemi, deg: (Number(m[1]) + Number(m[2]) / 60 + Number(m[3]) / 3600) * (hemi === 'S' || hemi === 'W' ? -1 : 1) }
      })
      let lat = v[0].deg, lon = v[1].deg
      if (v[0].hemi === 'E' || v[0].hemi === 'W' || v[1].hemi === 'N' || v[1].hemi === 'S') [lat, lon] = [lon, lat]
      rows.push({ kind: 'dms', a: lat, b: lon, line })
      continue
    }
    const toks = [...line.matchAll(/[-+]?\d+(?:\.\d+)?/g)].map((m) => m[0])
    const vals = toks.map(Number)
    let pair
    if (vals.filter((v) => Math.abs(v) > 1000).length >= 2) {
      // projected: the two biggest numbers are easting and northing (ids and elevations are smaller)
      pair = vals.map((v, i) => [Math.abs(v), i]).sort((x, y) => y[0] - x[0]).slice(0, 2).map((x) => x[1]).sort((x, y) => x - y).map((i) => vals[i])
    } else {
      const dec = toks.filter((t) => t.includes('.')).map(Number)
      pair = dec.length >= 2 ? dec.slice(0, 2) : vals.length >= 2 ? vals.slice(-2) : null
    }
    if (pair) rows.push({ kind: 'num', a: pair[0], b: pair[1], line }); else bad.push(line)
  }
  return { rows, bad }
}

// ref = [lon, lat] where the parcel is known to be roughly. Returns candidates, nearest first.
export function findCandidates(rows, ref = null) {
  const out = []
  const add = (label, fn) => {
    let pts
    try { pts = rows.map(fn) } catch { return }
    if (pts.some((p) => !p || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) || !pts.every(inEthiopia)) return
    const c = [pts.reduce((s, p) => s + p[0], 0) / pts.length, pts.reduce((s, p) => s + p[1], 0) / pts.length]
    out.push({ label, pts, centre: c, dist: ref ? geoDistance(ref, c) : null })
  }
  if (rows.length && rows.every((r) => r.kind === 'dms')) add('Latitude / longitude (degrees, minutes, seconds)', (r) => [r.b, r.a])
  else if (rows.length && rows.every((r) => Math.abs(r.a) <= 180 && Math.abs(r.b) <= 180)) {
    add('WGS 84 latitude, longitude (decimal degrees)', (r) => [r.b, r.a])
    add('WGS 84 longitude, latitude (swapped)', (r) => [r.a, r.b])
  } else if (rows.length) {
    for (const zone of [36, 37, 38]) {
      for (const [id, name] of [[`EPSG:326${zone}`, 'WGS 84'], [`EPSG:201${zone}`, 'Adindan']]) {
        const crs = resolveCrs(id)
        const label = `${name} / UTM ${zone}N`
        add(label, (r) => fromCrs(crs, [r.a, r.b]))
        add(`${label}, northing first`, (r) => fromCrs(crs, [r.b, r.a]))
      }
    }
  }
  return out.sort((x, y) => (x.dist ?? 0) - (y.dist ?? 0))
}

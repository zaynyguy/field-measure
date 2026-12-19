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
    // "1,030,206.70" -> "1030206.70" (thousands separators); keep "P1,183485.10,1030206.70" intact
    const line = raw.trim().replace(/(?<![\d.])\d{1,3}(?:,\d{3})+(?:\.\d+)?(?![\d,])/g, (m) => m.replace(/,/g, ''))
    if (!line) continue
    // decimal degrees with hemisphere letters: 9.3100° N, 42.1200° E
    const hem = [...line.matchAll(/(\d{1,3}(?:\.\d+)?)\s*°?\s*([NSEWnsew])\b/g)]
    if (hem.length >= 2 && !DMS.test(line)) {
      DMS.lastIndex = 0
      const v = hem.slice(0, 2).map((m) => ({ hemi: m[2].toUpperCase(), deg: Number(m[1]) * (/[SsWw]/.test(m[2]) ? -1 : 1) }))
      const latFirst = v[0].hemi === 'N' || v[0].hemi === 'S'
      rows.push({ kind: 'dms', a: latFirst ? v[0].deg : v[1].deg, b: latFirst ? v[1].deg : v[0].deg, line })
      continue
    }
    DMS.lastIndex = 0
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

// No georeferenced reading fits: the plan is probably on a local grid (small numbers, or a city grid).
// Return it as a shape in metres relative to its first point, to be placed on the map by hand.
export function asLocalPlan(rows) {
  if (rows.length < 2) return null
  const [x0, y0] = [rows[0].a, rows[0].b]
  return rows.map((r) => [r.a - x0, r.b - y0])
}

// Where does a pasted string say to look? Accepts "9.31, 42.12", "9°18'36"N 42°07'12"E",
// and Google Maps links (.../@9.31,42.12,17z, ...!3d9.31!4d42.12, ?q=9.31,42.12, ?ll=...).
// Returns {lat, lon} or null. Short links (maps.app.goo.gl) cannot be opened from a web page.
export function parseLocation(text) {
  const t = decodeURIComponent(String(text).trim().replace(/\+/g, ' ')).replace(/%/g, '')
  let m = /!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/.exec(t) || /@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/.exec(t)
    || /[?&](?:q|ll|query|center)=(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)/.exec(t)
  if (m) return fix(Number(m[1]), Number(m[2]))
  const { rows } = parseCoordinates(t.split(/\r?\n/)[0])
  if (rows.length === 1) {
    const r = rows[0]
    if (r.kind === 'dms') return fix(r.a, r.b)
    if (/^\s*-?\d+(?:\.\d+)?\s*[,;\s]\s*-?\d+(?:\.\d+)?\s*$/.test(t)) return fix(r.a, r.b)
  }
  return null
}
function fix(a, b) {
  if (Math.abs(a) <= 90 && Math.abs(b) <= 180) return { lat: a, lon: b }
  return null
}
export const isShortMapsLink = (t) => /(?:maps\.app\.goo\.gl|goo\.gl\/maps)/i.test(t)

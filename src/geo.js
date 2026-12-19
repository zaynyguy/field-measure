// Pure geometry. No DOM, no map library: portable to any JS runtime.
// Located points are [lon, lat] in degrees (WGS 84); local points are [x, y] in metres.

const A = 6378137; // WGS 84 semi-major axis
const F = 1 / 298.257223563;
const E2 = F * (2 - F);
const E = Math.sqrt(E2);
const rad = (d) => (d * Math.PI) / 180;

export const openRing = (r) => {
  const n = r.length
  return n > 1 && r[0][0] === r[n - 1][0] && r[0][1] === r[n - 1][1] ? r.slice(0, -1) : r
}

// Authalic latitude function q: with x = a*lon, y = a*q/2 the ellipsoid maps to the plane
// with areas preserved exactly (Lambert cylindrical equal-area), so the shoelace formula
// gives true ellipsoidal area, not a UTM grid area.
function q(phi) {
  const s = Math.sin(phi)
  return (1 - E2) * (s / (1 - E2 * s * s) - Math.log((1 - E * s) / (1 + E * s)) / (2 * E))
}

export function planarArea(ring) {
  const p = openRing(ring)
  if (p.length < 3) return 0
  const [ox, oy] = p[0]
  let sum = 0
  for (let i = 0; i < p.length; i++) {
    const [x1, y1] = p[i]
    const [x2, y2] = p[(i + 1) % p.length]
    sum += (x1 - ox) * (y2 - oy) - (x2 - ox) * (y1 - oy)
  }
  return Math.abs(sum) / 2
}

export function geoArea(ring) {
  const xy = openRing(ring).map(([lon, lat]) => [A * rad(lon), (A * q(rad(lat))) / 2])
  return planarArea(xy)
}

export const planarDistance = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1])

function haversine([lon1, lat1], [lon2, lat2]) {
  const dLat = rad(lat2 - lat1)
  const dLon = rad(lon2 - lon1)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2
  return 2 * 6371008.8 * Math.asin(Math.sqrt(h))
}

// Vincenty inverse on the WGS 84 ellipsoid (sub-millimetre). Falls back to haversine
// for the rare nearly-antipodal case where it does not converge.
export function geoDistance([lon1, lat1], [lon2, lat2]) {
  const b = A * (1 - F)
  const L = rad(lon2 - lon1)
  const U1 = Math.atan((1 - F) * Math.tan(rad(lat1)))
  const U2 = Math.atan((1 - F) * Math.tan(rad(lat2)))
  const sinU1 = Math.sin(U1), cosU1 = Math.cos(U1)
  const sinU2 = Math.sin(U2), cosU2 = Math.cos(U2)
  let lambda = L, prev, iter = 0
  let sinSigma, cosSigma, sigma, cos2Alpha, cos2SigmaM
  do {
    const sinL = Math.sin(lambda), cosL = Math.cos(lambda)
    sinSigma = Math.hypot(cosU2 * sinL, cosU1 * sinU2 - sinU1 * cosU2 * cosL)
    if (sinSigma === 0) return 0
    cosSigma = sinU1 * sinU2 + cosU1 * cosU2 * cosL
    sigma = Math.atan2(sinSigma, cosSigma)
    const sinAlpha = (cosU1 * cosU2 * sinL) / sinSigma
    cos2Alpha = 1 - sinAlpha * sinAlpha
    cos2SigmaM = cos2Alpha !== 0 ? cosSigma - (2 * sinU1 * sinU2) / cos2Alpha : 0
    const C = (F / 16) * cos2Alpha * (4 + F * (4 - 3 * cos2Alpha))
    prev = lambda
    lambda = L + (1 - C) * F * sinAlpha * (sigma + C * sinSigma * (cos2SigmaM + C * cosSigma * (-1 + 2 * cos2SigmaM ** 2)))
  } while (Math.abs(lambda - prev) > 1e-12 && ++iter < 100)
  if (iter >= 100) return haversine([lon1, lat1], [lon2, lat2])
  const u2 = (cos2Alpha * (A * A - b * b)) / (b * b)
  const k1 = 1 + (u2 / 16384) * (4096 + u2 * (-768 + u2 * (320 - 175 * u2)))
  const k2 = (u2 / 1024) * (256 + u2 * (-128 + u2 * (74 - 47 * u2)))
  const dSigma = k2 * sinSigma * (cos2SigmaM + (k2 / 4) * (cosSigma * (-1 + 2 * cos2SigmaM ** 2) -
    (k2 / 6) * cos2SigmaM * (-3 + 4 * sinSigma ** 2) * (-3 + 4 * cos2SigmaM ** 2)))
  return b * k1 * (sigma - dSigma)
}


// ---- local tangent-plane offsets on the WGS 84 ellipsoid ----
// Move a point by metres east/north measured along the ground (not UTM grid metres), so
// distances stay true to the millimetre over parcel-sized areas.
const deg = (r) => (r * 180) / Math.PI
function radii(phi) {
  const w = 1 - E2 * Math.sin(phi) ** 2
  return { M: (A * (1 - E2)) / w ** 1.5, N: A / Math.sqrt(w) }
}
export function offsetEN([lon, lat], dE, dN) {
  const phi = rad(lat)
  const phiMid = phi + dN / (2 * radii(phi).M)
  const r = radii(phiMid)
  return [lon + deg(dE / (r.N * Math.cos(phiMid))), lat + deg(dN / r.M)]
}
// Inverse of offsetEN: [east, north] metres of `to` relative to `from`.
export function enuFrom([lon0, lat0], [lon, lat]) {
  const phiMid = rad((lat0 + lat) / 2)
  const r = radii(phiMid)
  return [rad(lon - lon0) * r.N * Math.cos(phiMid), rad(lat - lat0) * r.M]
}

// Bearing in degrees clockwise from north, for planar (local/grid) points.
export function planarBearing(a, b) {
  const deg = (Math.atan2(b[0] - a[0], b[1] - a[1]) * 180) / Math.PI
  return (deg + 360) % 360
}

function segmentsCross(p1, p2, p3, p4) {
  const d = (a, b, c) => (c[0] - a[0]) * (b[1] - a[1]) - (b[0] - a[0]) * (c[1] - a[1])
  const d1 = d(p3, p4, p1), d2 = d(p3, p4, p2), d3 = d(p1, p2, p3), d4 = d(p1, p2, p4)
  return d1 * d2 < 0 && d3 * d4 < 0
}

// True when the outline crosses itself (a "bow-tie"), which makes the area meaningless.
export function selfIntersects(ring) {
  const p = openRing(ring)
  const n = p.length
  if (n < 4) return false
  for (let i = 0; i < n; i++) {
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue
      if (segmentsCross(p[i], p[(i + 1) % n], p[j], p[(j + 1) % n])) return true
    }
  }
  return false
}

// m = { kind: 'geo' | 'local', mode: 'area' | 'line', pts: [[x,y],...] }
export function summarize(m) {
  const dist = m.kind === 'geo' ? geoDistance : planarDistance
  const pts = m.pts
  const closed = m.mode === 'area' && pts.length >= 3
  const legs = []
  for (let i = 0; i < pts.length - 1; i++) legs.push(dist(pts[i], pts[i + 1]))
  if (closed) legs.push(dist(pts[pts.length - 1], pts[0]))
  const length = legs.reduce((s, v) => s + v, 0)
  return {
    closed,
    legs,
    length,
    perimeter: closed ? length : null,
    area: closed ? (m.kind === 'geo' ? geoArea(pts) : planarArea(pts)) : null,
    intersects: closed && selfIntersects(pts),
  }
}

// How much to trust a GPS-derived result. Position error of `acc` metres moves the outline,
// so an area can be wrong by about perimeter * acc, and a short side by about 1.4 * acc.
// 'poor' = the error is comparable to the thing being measured (e.g. a room indoors).
export function reliability(s, acc) {
  if (acc == null || !s.length) return { level: 'ok', ratio: 0 }
  const ratio = s.closed ? (s.perimeter * acc) / s.area : (1.4 * acc) / Math.min(...s.legs)
  return { level: ratio > 0.5 ? 'poor' : ratio > 0.15 ? 'rough' : 'ok', ratio }
}

// Combine repeated GPS fixes into one position. Fixes much worse than the median are
// dropped; the rest are weighted by 1/accuracy^2. Reported accuracy is the mean of the
// used fixes' own accuracy: deliberately not divided by sqrt(n), because consecutive GPS
// fixes are correlated and averaging does not remove that error.
export function averageFixes(fixes) {
  if (!fixes.length) return null
  const accs = fixes.map((f) => f.acc).sort((a, b) => a - b)
  const median = accs[Math.floor(accs.length / 2)]
  const used = fixes.filter((f) => f.acc <= median * 1.5)
  let w = 0, lon = 0, lat = 0
  for (const f of used) {
    const wi = 1 / Math.max(f.acc, 0.5) ** 2
    w += wi
    lon += f.lon * wi
    lat += f.lat * wi
  }
  const mean = [lon / w, lat / w]
  // Repeatability: RMS distance of the used fixes from their weighted mean, in metres.
  const spread = Math.sqrt(used.reduce((s, f) => { const [e, n] = enuFrom(mean, [f.lon, f.lat]); return s + e * e + n * n }, 0) / used.length)
  return {
    lonlat: mean,
    spread,
    acc: used.reduce((s, f) => s + f.acc, 0) / used.length,
    used: used.length,
    total: fixes.length,
  }
}

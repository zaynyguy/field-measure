import { offsetEN, enuFrom } from './geo.js'

const bearingOf = (e, n) => ((Math.atan2(e, n) * 180) / Math.PI + 360) % 360

// Put a tape-measured (local, metres: x = east, y = north) shape on the earth.
//   local : [[x, y], ...]
//   a1    : { index, lonlat }   corner whose real position is known
//   opts  : { direction }       wanted bearing (deg from north) of side a1 -> next corner, or
//           { a2: { index, lonlat } }  a second located corner; sets the rotation and reports
//                                      how far the tape and the GPS disagree.
// Rotation is the only free parameter: tape distances are never stretched.
export function placeShape(local, a1, opts = {}) {
  const n = local.length
  const o = local[a1.index]
  if (!o) throw new Error('Pick a corner that exists')
  let theta = 0
  const out = {}
  if (opts.a2) {
    if (opts.a2.index === a1.index) throw new Error('Pick two different corners')
    const t = local[opts.a2.index]
    const v = [t[0] - o[0], t[1] - o[1]]
    const [we, wn] = enuFrom(a1.lonlat, opts.a2.lonlat)
    if (!Math.hypot(...v)) throw new Error('Those two corners are at the same spot')
    theta = bearingOf(we, wn) - bearingOf(v[0], v[1])
    out.tape = Math.hypot(...v)
    out.gps = Math.hypot(we, wn)
    out.mismatch = out.gps - out.tape
  } else if (opts.direction != null && opts.direction !== '') {
    const nx = local[(a1.index + 1) % n]
    const v = [nx[0] - o[0], nx[1] - o[1]]
    if (!Math.hypot(...v)) throw new Error('The next corner is at the same spot')
    theta = Number(opts.direction) - bearingOf(v[0], v[1])
  }
  const c = Math.cos((theta * Math.PI) / 180), s = Math.sin((theta * Math.PI) / 180)
  out.rotation = ((theta % 360) + 360) % 360
  out.pts = local.map(([x, y]) => {
    const dx = x - o[0], dy = y - o[1]
    return offsetEN(a1.lonlat, dx * c + dy * s, -dx * s + dy * c)
  })
  return out
}

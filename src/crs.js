import proj4 from 'proj4'
import { offsetEN } from './geo.js'

// Coordinate systems. Internally everything is WGS 84 lon/lat; these convert for display,
// typed input and export.

const GEOG_WGS84 = 'GEOGCS["GCS_WGS_1984",DATUM["D_WGS_1984",SPHEROID["WGS_1984",6378137.0,298.257223563]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]]'
const GEOG_ADINDAN = 'GEOGCS["GCS_Adindan",DATUM["D_Adindan",SPHEROID["Clarke_1880_RGS",6378249.145,293.465]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]]'

export const utmZone = (lon) => Math.min(60, Math.max(1, Math.floor((lon + 180) / 6) + 1))

function projWkt(name, geog, zone, south) {
  return `PROJCS["${name}",${geog},PROJECTION["Transverse_Mercator"],PARAMETER["False_Easting",500000.0],` +
    `PARAMETER["False_Northing",${south ? '10000000.0' : '0.0'}],PARAMETER["Central_Meridian",${zone * 6 - 183}.0],` +
    `PARAMETER["Scale_Factor",0.9996],PARAMETER["Latitude_Of_Origin",0.0],UNIT["Meter",1.0]]`
}

function wgsUtm(zone, south) {
  return {
    id: `EPSG:${(south ? 32700 : 32600) + zone}`,
    label: `WGS 84 / UTM ${zone}${south ? 'S' : 'N'}`,
    def: `+proj=utm +zone=${zone}${south ? ' +south' : ''} +datum=WGS84 +units=m +no_defs`,
    geographic: false,
    wkt: projWkt(`WGS_1984_UTM_Zone_${zone}${south ? 'S' : 'N'}`, GEOG_WGS84, zone, south),
  }
}

// Adindan with the mean Ethiopia datum shift: good to a few metres only.
function adindanUtm(zone) {
  return {
    id: `EPSG:201${zone}`,
    label: `Adindan / UTM ${zone}N (approx.)`,
    def: `+proj=utm +zone=${zone} +ellps=clrk80 +towgs84=-165,-11,206,0,0,0,0 +units=m +no_defs`,
    geographic: false,
    wkt: projWkt(`Adindan_UTM_Zone_${zone}N`, GEOG_ADINDAN, zone, false),
  }
}

export const CRS_CHOICES = [
  { id: 'WGS84', label: 'WGS 84: latitude / longitude' },
  { id: 'UTM', label: 'WGS 84 / UTM: easting / northing (zone chosen automatically)' },
  { id: 'EPSG:32636', label: 'WGS 84 / UTM 36N' },
  { id: 'EPSG:32637', label: 'WGS 84 / UTM 37N' },
  { id: 'EPSG:32638', label: 'WGS 84 / UTM 38N' },
  { id: 'EPSG:20136', label: 'Adindan / UTM 36N (approx.)' },
  { id: 'EPSG:20137', label: 'Adindan / UTM 37N (approx.)' },
  { id: 'EPSG:20138', label: 'Adindan / UTM 38N (approx.)' },
]

// ref = [lon, lat] used to pick the zone for 'UTM'.
export function resolveCrs(id, ref = [38.75, 9.0]) {
  switch (id) {
    case 'WGS84':
      return { id: 'EPSG:4326', label: 'WGS 84', geographic: true, wkt: GEOG_WGS84, def: null }
    case 'UTM':
      return wgsUtm(utmZone(ref[0]), ref[1] < 0)
    case 'EPSG:32637': return wgsUtm(37, false)
    case 'EPSG:32638': return wgsUtm(38, false)
    case 'EPSG:20137': return adindanUtm(37)
    case 'EPSG:20138': return adindanUtm(38)
    default: {
      let m
      if ((m = /^EPSG:(326|327)(\d\d)$/.exec(id))) return wgsUtm(Number(m[2]), m[1] === '327')
      if ((m = /^EPSG:201(\d\d)$/.exec(id))) return adindanUtm(Number(m[1]))
      throw new Error(`Unknown coordinate system: ${id}`)
    }
  }
}

export const toCrs = (crs, lonlat) => (crs.geographic ? lonlat.slice() : proj4('WGS84', crs.def).forward(lonlat))
export const fromCrs = (crs, xy) => (crs.geographic ? xy.slice() : proj4('WGS84', crs.def).inverse(xy))

// Move a located point by metres east/north along the ground (see geo.offsetEN).
export const offsetLonLat = (lonlat, dx, dy) => offsetEN(lonlat, dx, dy)

export function formatCoord(crs, value, axis) {
  if (crs.geographic) return value.toFixed(7)
  return value.toFixed(3)
}

export const axisLabels = (crs) => (crs.geographic ? ['Latitude', 'Longitude'] : ['Easting', 'Northing'])

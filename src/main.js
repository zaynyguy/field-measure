import L from 'leaflet'
import 'leaflet-rotate'
import 'leaflet/dist/leaflet.css'
import './style.css'
import { summarize, averageFixes, planarBearing, reliability, offsetEN, enuFrom, geoDistance } from './geo.js'
import { parseCoordinates, findCandidates, CITIES, asLocalPlan, parseLocation, isShortMapsLink } from './detect.js'
import { CRS_CHOICES, resolveCrs, toCrs, fromCrs, offsetLonLat } from './crs.js'
import { placeShape } from './place.js'
import { buildExport, FORMATS } from './exporters.js'

const $ = (s) => document.querySelector(s)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const LEN = { m: 1, km: 1000, ft: 0.3048 }
const AREA = { m2: 1, ha: 1e4, acre: 4046.8564224, ft2: 0.09290304, km2: 1e6 }
const AREA_LABEL = { m2: 'm²', ha: 'ha', acre: 'acres', ft2: 'ft²', km2: 'km²' }
const GATES = [0, 20, 10, 5, 3, 2, 1, 0.5, 0.2, 0.1, 0.05] // metres; 0 = off

// ---------- state ----------
const fresh = () => ({ name: '', kind: 'geo', mode: 'area', pts: [] })
let state = fresh() // pts: [{ p: [x,y], acc: number|null }]
const savedPrefs = JSON.parse(localStorage.getItem('fm.prefs') || '{}')
const prefs = { crsId: 'UTM', len: 'auto', area: 'auto', avg: 5, gate: 0, ...savedPrefs }
if ((savedPrefs.v || 0) < 2) { prefs.len = 'auto'; prefs.area = 'auto' }
if ((savedPrefs.v || 0) < 3) prefs.gate = 5 // v3: refuse GPS points worse than ±5 m by default
prefs.v = 3
try { state = { ...fresh(), ...JSON.parse(localStorage.getItem('fm.current') || '{}') } } catch { /* start fresh */ }
const persist = () => {
  localStorage.setItem('fm.current', JSON.stringify(state))
  localStorage.setItem('fm.prefs', JSON.stringify(prefs))
}
let tapMode = true, tapeOpen = false // tapping the map adds points straight away, like Google Maps' measure tool

const meas = () => ({ name: state.name || 'Measurement', kind: state.kind, mode: state.mode, pts: state.pts.map((x) => x.p), acc: state.pts.map((x) => x.acc) })
// Reference position used to pick the UTM zone when "automatic" is selected.
const refLonLat = () => (state.kind === 'geo' && state.pts[0] ? state.pts[0].p : lastFix ? [lastFix.lon, lastFix.lat] : [map.getCenter().lng, map.getCenter().lat])
const currentCrs = () => resolveCrs(prefs.crsId, refLonLat())

function toast(msg, ms = 4000, soft = false) {
  const t = $('#toast')
  if (soft && !t.hidden) return // low-priority notices never replace a message that is showing
  t.textContent = msg; t.hidden = false
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), ms)
}

// ---------- map ----------
const dark = matchMedia('(prefers-color-scheme: dark)').matches
const map = L.map('map', { zoomControl: false, attributionControl: true, maxZoom: 22, rotate: true, bearing: 0, touchRotate: true, shiftKeyRotate: true, rotateControl: false }).setView([9.03, 38.74], 6)
const sat = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', { maxZoom: 22, maxNativeZoom: 19, attribution: 'Imagery © Esri' })
const street = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 22, maxNativeZoom: 19, attribution: '© OpenStreetMap' })
const plain = L.gridLayer({ maxZoom: 22, attribution: 'No imagery' })
plain.createTile = () => {
  const c = document.createElement('canvas'); c.width = c.height = 256
  const g = c.getContext('2d')
  g.fillStyle = dark ? '#16213a' : '#e8edf2'; g.fillRect(0, 0, 256, 256)
  g.strokeStyle = dark ? '#ffffff14' : '#64748b30'; g.strokeRect(0.5, 0.5, 255, 255)
  return c
}
sat.addTo(map)
L.control.layers({ Satellite: sat, Streets: street, 'Plain grid': plain }, null, { position: 'topright' }).addTo(map)
L.control.zoom({ position: 'topright' }).addTo(map)
L.control.scale({ imperial: false, position: 'bottomleft' }).addTo(map)
const shapeLayer = L.layerGroup().addTo(map)
const labelLayer = L.layerGroup().addTo(map)
const gpsLayer = L.layerGroup().addTo(map)
new ResizeObserver(() => map.invalidateSize()).observe($('#stage'))
const previewLayer = L.layerGroup().addTo(map)
let moveMode = false
let popupClosedAt = 0
map.on('popupclose', () => { popupClosedAt = Date.now() })
map.on('click', (e) => {
  if (Date.now() - popupClosedAt < 400) return // the tap that dismissed a popup is not a new point
  if (moveMode) return moveShapeTo([e.latlng.lng, e.latlng.lat])
  if (tapMode && state.kind === 'geo') addPoint([e.latlng.lng, e.latlng.lat], null)
})

// Satellite imagery ends at a different zoom in every place. Esri publishes a tile map saying
// which levels exist at a spot; past the last real level we enlarge that tile instead of
// showing the grey "no data" placeholder.
const availCache = new Map()
const tileXY = (lat, lon, z) => {
  const n = 2 ** z, r = (lat * Math.PI) / 180
  return { x: Math.floor(((lon + 180) / 360) * n), y: Math.floor(((1 - Math.asinh(Math.tan(r)) / Math.PI) / 2) * n) }
}
async function esriHasLevel(z, lat, lon) {
  const { x, y } = tileXY(lat, lon, z), key = `${z}/${y}/${x}`
  if (availCache.has(key)) return availCache.get(key)
  for (let attempt = 0; attempt < 3; attempt++) { // mobile networks drop requests: retry before giving up
    try {
      const r = await fetch(`https://services.arcgisonline.com/arcgis/rest/services/World_Imagery/MapServer/tilemap/${z}/${y}/${x}/1/1?f=json`)
      const ok = (await r.json()).data?.[0] === 1
      availCache.set(key, ok)
      return ok
    } catch { await sleep(400 * (attempt + 1)) }
  }
  return null
}
async function esriMaxNative(lat, lon) {
  let lo = 12, hi = 19 // availability only ever shrinks as zoom grows, so binary-search it
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    const has = await esriHasLevel(mid, lat, lon)
    if (has === null) return null
    if (has) lo = mid; else hi = mid - 1
  }
  return lo
}
let nativeTimer, noticeFor = null
function checkImagery(retries = 3) {
  clearTimeout(nativeTimer)
  nativeTimer = setTimeout(async () => {
    if (!map.hasLayer(sat) || map.getZoom() < 15) return
    const c = map.getCenter()
    const max = await esriMaxNative(c.lat, c.lng)
    if (!max) { if (retries > 0) checkImagery(retries - 1); return }
    if (max !== sat.options.maxNativeZoom) { sat.options.maxNativeZoom = max; sat.redraw() }
    if (map.getZoom() > max && noticeFor !== max && $('#toast').hidden) {
      noticeFor = max
      const cm = Math.round((15654303 * Math.cos((c.lat * Math.PI) / 180)) / 2 ** max) // cm per pixel
      toast(`Imagery here ends at about ${cm} cm per pixel, so closer views are enlarged. Your points are still exact.`, 6000, true)
    }
  }, 500)
}
// Capture date + stated position accuracy of the picture under the map centre (Esri metadata layer).
let imgNote = ''
async function imageryInfo(lat, lon) {
  try {
    const r = await fetch(`https://services.arcgisonline.com/arcgis/rest/services/World_Imagery/MapServer/4/query?f=json&geometry=${lon},${lat}&geometryType=esriGeometryPoint&inSR=4326&spatialRel=esriSpatialRelIntersects&outFields=SRC_DATE2,SRC_ACC,SRC_RES&returnGeometry=false`)
    const f = (await r.json()).features?.find((x) => x.attributes.SRC_DATE2) // skip the undated 15 m backdrop
    if (!f) return ''
    const a = f.attributes, d = new Date(a.SRC_DATE2)
    return `Picture taken ${d.toLocaleString('en', { month: 'short', year: 'numeric', timeZone: 'UTC' })}, may sit ±${Math.round(a.SRC_ACC)} m off the ground`
  } catch { return '' }
}
function setImgNote(t) {
  if (t === imgNote) return
  if (imgNote) map.attributionControl.removeAttribution(imgNote)
  imgNote = t
  if (t) map.attributionControl.addAttribution(t)
}
let infoTimer
function updateImgNote() {
  clearTimeout(infoTimer)
  infoTimer = setTimeout(async () => {
    if (!map.hasLayer(sat) || map.getZoom() < 12) return setImgNote('')
    const c = map.getCenter()
    setImgNote(await imageryInfo(c.lat, c.lng))
  }, 700)
}
map.on('moveend', () => checkImagery())
map.on('moveend', updateImgNote)
map.on('baselayerchange', updateImgNote)
map.on('baselayerchange', () => checkImagery())

function addPoint(p, acc) {
  state.pts.push({ p, acc })
  navigator.vibrate?.(25)
  persist(); render()
}

// ---------- GPS ----------
let watchId = null, lastFix = null, capture = null, wakeLock = null
const accText = (a) => (a < 1 ? `${(a * 100).toFixed(a < 0.1 ? 1 : 0)} cm` : `${a.toFixed(1)} m`)
const accClass = (a) => (a <= 0.5 ? 'rtk' : a <= 3 ? 'good' : a <= 10 ? 'ok' : 'poor')

function setPill(text, cls) {
  const el = $('#gpsPill')
  el.className = `chip ${cls ?? 'off'}`
  el.querySelector('span').textContent = text
}
function startGps() {
  if (watchId !== null) return
  if (!navigator.geolocation) return toast('This browser has no GPS access.')
  setPill('Searching…', 'wait')
  watchId = navigator.geolocation.watchPosition(onFix, onGpsError, { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 })
  navigator.wakeLock?.request('screen').then((l) => (wakeLock = l)).catch(() => {})
}
function stopGps() {
  if (watchId === null) return
  navigator.geolocation.clearWatch(watchId)
  watchId = null; lastFix = null; gpsLayer.clearLayers()
  wakeLock?.release().catch(() => {}); wakeLock = null
  setPill('GPS off'); $('#readout').hidden = true
}
function onFix(pos) {
  const { longitude: lon, latitude: lat, accuracy: acc } = pos.coords
  lastFix = { lon, lat, acc, t: pos.timestamp }
  capture?.push(lastFix)
  setPill(`±${accText(acc)}`, accClass(acc))
  gpsLayer.clearLayers()
  L.circle([lat, lon], { radius: acc, color: '#3b82f6', weight: 1, fillOpacity: 0.12 }).addTo(gpsLayer)
  L.circleMarker([lat, lon], { radius: 7, color: '#fff', weight: 3, fillColor: '#3b82f6', fillOpacity: 1 }).addTo(gpsLayer)
  const crs = currentCrs(), c = toDisp(crs, [lon, lat])
  $('#readout').textContent = crs.geographic ? `${c[0].toFixed(7)}, ${c[1].toFixed(7)}` : `E ${c[0].toFixed(3)}   N ${c[1].toFixed(3)}`
  $('#readout').hidden = false
  if (!onFix.centred && !state.pts.length) { map.setView([lat, lon], 18); onFix.centred = true }
}
function onGpsError(err) {
  const why = { 1: 'Location permission was denied. Allow it in the browser/site settings.', 2: 'Position unavailable. Try outdoors.', 3: 'GPS timed out. Try again outdoors.' }
  toast(why[err.code] ?? err.message)
  if (err.code === 1) { watchId = null; setPill('GPS off') }
}

// Average GPS fixes into one position. Only fixes within the accuracy limit count; the
// averaging window starts at the first good fix. Calling again while waiting cancels.
async function captureGps(status) {
  if (capture) { capture.cancel(); return { cancelled: true } }
  startGps()
  const secs = Number(prefs.avg), gate = Number(prefs.gate) || 0
  const good = []
  let best = Infinity, tStart = null, cancelled = false
  capture = { cancel: () => { cancelled = true }, push(f) { best = Math.min(best, f.acc); if (!gate || f.acc <= gate) { tStart ??= Date.now(); good.push(f) } } }
  const t0 = Date.now()
  while (!cancelled) {
    const now = Date.now()
    if (tStart !== null && now - tStart >= secs * 1000) break
    if (tStart === null && now - t0 > 60000) break
    if (tStart === null) status('Cancel', lastFix ? `±${accText(lastFix.acc)} → ±${accText(gate || 1)}` : 'Waiting for GPS…', 0)
    else status(`Hold still ${Math.max(0, Math.ceil(secs - (now - tStart) / 1000))} s`, `${good.length} fixes · tap = cancel`, (now - tStart) / (secs * 1000))
    await sleep(200)
  }
  capture = null
  return { cancelled, avg: cancelled ? null : averageFixes(good), best, gate }
}
function failMessage(r) {
  if (r.best === Infinity) return 'No GPS fix received. Check location permission and try outdoors.'
  const indoors = r.best > 15 ? ' That is typical indoors: GPS cannot measure a room. Use Tape mode (Settings) and type the wall lengths.' : ' Move to open sky and wait, or change the limit in Settings.'
  return `Not added: the best GPS accuracy was ±${accText(r.best)}, worse than your ±${accText(r.gate)} limit.${indoors}`
}

function setAdd(title, sub, p) {
  const b = $('#btnAddGps')
  b.querySelector('.lbl').innerHTML = `<b>${title}</b><small>${sub}</small>`
  let bar = b.querySelector('.bar')
  if (!bar) { bar = document.createElement('i'); bar.className = 'bar'; b.append(bar) }
  bar.style.setProperty('--p', p ?? 0)
  b.classList.toggle('busy', p !== null)
}
function idleAdd() {
  const g = Number(prefs.gate)
  $('#btnAddGps').querySelector('.bar')?.remove()
  $('#btnAddGps').classList.remove('busy')
  $('#btnAddGps .lbl').innerHTML = tapMode ? '<b>Add at crosshair</b><small>or tap the map</small>' : `<b>Add point</b><small id="gateNote">${g ? `Limit ±${accText(g)}` : 'Any accuracy'}</small>`
}
async function addGpsPoint() {
  if (state.kind !== 'geo') return
  if (tapMode) { const c = map.getCenter(); return addPoint([c.lng, c.lat], null) } // crosshair placement
  const r = await captureGps((t, s, p) => setAdd(t, s, p))
  idleAdd()
  if (r.cancelled) return toast('Cancelled.')
  if (!r.avg) return toast(failMessage(r), 7000)
  addPoint(r.avg.lonlat, r.avg.acc)
  toast(`Point ${state.pts.length} added · ±${accText(r.avg.acc)} · repeatability ${accText(r.avg.spread)} · ${r.avg.used} of ${r.avg.total} fixes used`)
}

// ---------- display helpers ----------
const fmt = (v, d) => v.toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d })
function lenParts(m) {
  const u = prefs.len === 'auto' ? (m >= 1000 ? 'km' : 'm') : prefs.len
  const v = m / LEN[u]
  return { v: fmt(v, v < 10 ? 3 : 2), u }
}
function areaParts(m2) {
  const u = prefs.area === 'auto' ? (m2 < 1e4 ? 'm2' : m2 < 1e7 ? 'ha' : 'km2') : prefs.area
  const v = m2 / AREA[u]
  return { v: fmt(v, v < 1 ? 4 : v < 100 ? 2 : 1), u: AREA_LABEL[u] }
}
const lenText = (m) => { const p = lenParts(m); return `${p.v} ${p.u}` }
const areaText = (m2) => { const p = areaParts(m2); return `${p.v} ${p.u}` }

// Coordinate <-> display order (geographic systems show latitude first).
const toDisp = (crs, lonlat) => { const c = toCrs(crs, lonlat); return crs.geographic ? [c[1], c[0]] : c }
const fromDisp = (crs, vals) => (crs.geographic ? [vals[1], vals[0]] : fromCrs(crs, vals))
const dispCoord = (crs, p) => (state.kind === 'local' ? p : toDisp(crs, p))
const parseCoord = (crs, vals) => (state.kind === 'local' ? vals : fromDisp(crs, vals))
const decimals = (crs) => (state.kind === 'local' ? 3 : crs.geographic ? 8 : 3)
const axes = (crs) => (crs.geographic ? ['Latitude', 'Longitude'] : ['Easting', 'Northing'])
const axisNames = (crs) => (state.kind === 'local' ? ['X (m)', 'Y (m)'] : axes(crs))

// ---------- rendering ----------
function render() {
  const local = state.kind === 'local'
  $('#map').hidden = local
  $('#sketch').hidden = !local
  $('#btnLocate').hidden = local
  $('#btnSearch').hidden = local
  for (const id of ['#btnAddGps', '#btnTap', '#btnTape']) $(id).hidden = local
  $('#btnPlace').hidden = !(local && state.pts.length >= 2)
  $('#formLeg').hidden = !(local || tapeOpen)
  $('#legHint').hidden = !(local || tapeOpen)
  $('#actions').classList.toggle('local', local)
  syncLegForm()
  $('#cross').hidden = !(tapMode && !local)
  if (local) renderSketch(); else renderMap()
  renderSummary(); renderDetails(); renderPoints(); renderExportOptions()
  for (const b of document.querySelectorAll('[data-mode]')) b.classList.toggle('on', b.dataset.mode === state.mode)
  for (const b of document.querySelectorAll('[data-kind]')) b.classList.toggle('on', b.dataset.kind === state.kind)
  $('#btnTap').classList.toggle('on', tapMode)
  const enough = state.pts.length >= (state.mode === 'area' ? 3 : 2)
  $('#btnFinish').hidden = !enough
  $('#btnFinish').textContent = state.mode === 'area' ? 'Finish parcel, start next' : 'Finish line, start next'
  drawSaved()
  $('#btnTape').classList.toggle('on', tapeOpen)
  $('#btnUndo').disabled = !state.pts.length
  if (!capture) idleAdd()
  if ($('#inName') !== document.activeElement) $('#inName').value = state.name
}

const shapeLatLngs = () => state.pts.map(({ p }) => [p[1], p[0]])

function drawLabels() {
  labelLayer.clearLayers()
  const m = meas(), n = m.pts.length
  if (n < 2) return
  const s = summarize(m)
  s.legs.forEach((len, i) => {
    const a = m.pts[i], b = m.pts[(i + 1) % n]
    L.marker([(a[1] + b[1]) / 2, (a[0] + b[0]) / 2], { interactive: false, keyboard: false, icon: L.divIcon({ className: '', html: `<span class="seg-label">${lenText(len)}</span>`, iconSize: [0, 0] }) }).addTo(labelLayer)
  })
}

function renderMap() {
  shapeLayer.clearLayers()
  const ll = shapeLatLngs()
  const casing = { color: '#ffffff', weight: 7, opacity: 0.85, fill: false }
  const style = { color: '#fbbf24', weight: 3.5, fillColor: '#fbbf24', fillOpacity: 0.18 }
  if (state.mode === 'area' && ll.length >= 3) { L.polygon(ll, casing).addTo(shapeLayer); L.polygon(ll, style).addTo(shapeLayer) }
  else if (ll.length >= 2) { L.polyline(ll, casing).addTo(shapeLayer); L.polyline(ll, style).addTo(shapeLayer) }
  state.pts.forEach((pt, i) => {
    const mk = L.marker([pt.p[1], pt.p[0]], { draggable: true, icon: L.divIcon({ className: '', html: `<div class="vtx">${i + 1}</div>`, iconSize: [28, 28], iconAnchor: [14, 14] }) })
    mk.on('drag', (e) => { pt.p = [e.latlng.lng, e.latlng.lat]; pt.acc = null; liveShape() })
    mk.on('dragend', () => { persist(); render() })
    mk.bindPopup(() => popupNode(i), { maxWidth: 260, autoPanPaddingTopLeft: [20, 80], autoPanPaddingBottomRight: [20, 260] })
    mk.addTo(shapeLayer)
  })
  drawLabels()
}
// While dragging, redraw only the outline and numbers (rebuilding markers would drop the drag).
function liveShape() {
  shapeLayer.eachLayer((l) => { if (l.setLatLngs) l.setLatLngs(shapeLatLngs()) })
  drawLabels(); renderSummary()
}

function renderSketch() {
  const pts = state.pts.map((x) => x.p)
  const host = $('#sketch')
  if (!pts.length) { host.innerHTML = '<p class="empty">Type a distance below and press <b>Add side</b> to start drawing.<br>The first side runs north unless you give a bearing.</p>'; return }
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1])
  const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys)
  const w = Math.max(maxX - minX, 0.01), h = Math.max(maxY - minY, 0.01), size = Math.max(w, h)
  const pad = size * 0.22, r = size * 0.022
  const P = pts.map(([x, y]) => `${x},${-y}`)
  const closed = state.mode === 'area' && pts.length >= 3
  const shape = closed
    ? `<polygon points="${P.join(' ')}" fill="rgb(5 150 105 / .16)" stroke="#059669" stroke-width="${r * 0.55}" stroke-linejoin="round"/>`
    : `<polyline points="${P.join(' ')}" fill="none" stroke="#059669" stroke-width="${r * 0.55}" stroke-linejoin="round" stroke-linecap="round"/>`
  const s = summarize(meas())
  const labels = s.legs.map((len, i) => {
    const a = pts[i], b = pts[(i + 1) % pts.length]
    return `<text x="${(a[0] + b[0]) / 2}" y="${-(a[1] + b[1]) / 2}" font-size="${r * 1.9}" text-anchor="middle" dy="${-r * 0.8}" fill="currentColor" paint-order="stroke" stroke="var(--surface-2)" stroke-width="${r * 0.6}">${lenText(len)}</text>`
  }).join('')
  const dots = pts.map(([x, y], i) => `<circle cx="${x}" cy="${-y}" r="${r * 1.15}" fill="#059669" stroke="#fff" stroke-width="${r * 0.3}"/><text x="${x}" y="${-y}" font-size="${r * 1.35}" font-weight="700" text-anchor="middle" dominant-baseline="central" fill="#fff">${i + 1}</text>`).join('')
  host.innerHTML = `<svg viewBox="${minX - pad} ${-maxY - pad} ${w + 2 * pad} ${h + 2 * pad}" preserveAspectRatio="xMidYMid meet" style="color:var(--ink)">${shape}${labels}${dots}</svg>`
}

const meanAccuracy = (m) => {
  const a = m.acc.filter((x) => x != null)
  return a.length ? a.reduce((s, v) => s + v, 0) / a.length : null
}
const figure = (p) => `<div class="figure"><span class="num">${p.v}</span><span class="unit">${p.u}</span></div>`

// The always-visible result: one number, one line, at most one status.
function renderSummary() {
  const m = meas(), n = m.pts.length, el = $('#summary')
  if (n < 2) {
    el.innerHTML = `<div class="tip">${n === 0
      ? (state.kind === 'geo' ? 'Stand at the first corner and press <b>Add point</b>. Walk to the next corner and repeat.' : 'Type the first side’s distance, then press <b>Add side</b>.')
      : (state.kind === 'geo' ? '<b>Point 1</b> saved. Walk to the next corner and add another.' : 'Add the next side.')}</div>${n === 0 && state.kind === 'geo' ? '<button type="button" class="ghost" id="btnImport2">Have coordinates from a plan? Import them</button>' : ''}`
    return
  }
  const s = summarize(m)
  const acc = state.kind === 'geo' ? meanAccuracy(m) : null
  const rel = acc != null ? reliability(s, acc) : { level: 'ok' }
  const accTag = acc != null ? `<span class="tag ${accClass(acc)}">±${accText(acc)}</span>` : ''
  let html
  if (s.closed) {
    const alt = prefs.area === 'auto' && s.area >= 1e4 && s.area < 1e7 ? `<span>${fmt(s.area, 0)} m²</span>` : ''
    html = figure(areaParts(s.area)) + `<div class="sub"><span>Perimeter ${lenText(s.perimeter)}</span>${alt}<span>${n} corners</span>${accTag}</div>`
  } else if (state.mode === 'area') {
    html = figure(lenParts(s.length)) + `<div class="sub"><span>${n} points. ${3 - n} more for an area</span>${accTag}</div>`
  } else {
    html = figure(lenParts(s.length)) + `<div class="sub"><span>${n} points</span>${accTag}</div>`
  }
  if (rel.level === 'poor') html = html.replace('class="figure"', 'class="figure dim"') + '<div class="alert"><span>Don’t use this number: GPS is too coarse for something this small.</span><button type="button" class="ghost" id="btnUseTape">Use tape</button></div>'
  else if (rel.level === 'rough') html += '<div class="sub"><span class="tag ok">Rough estimate: GPS error is a big part of this size</span></div>'
  if (s.intersects && rel.level !== 'poor') html += '<div class="sub"><span class="tag bad">Outline crosses itself: area is not meaningful</span></div>'
  el.innerHTML = html
}

function renderDetails() {
  const m = meas(), n = m.pts.length, el = $('#detailsBody')
  if (n < 2) { el.innerHTML = '<p class="hint">Add points to see each side and the accuracy notes.</p>'; return }
  const s = summarize(m)
  const acc = state.kind === 'geo' ? meanAccuracy(m) : null
  let html = ''
  if (s.intersects) html += '<div class="warn">The outline crosses itself, so the area is not meaningful. Check the point order or drag a point.</div>'
  if (acc != null && reliability(s, acc).level === 'poor') html += `<div class="warn"><b>Do not use this result.</b> GPS accuracy is ±${accText(acc)}, but the shape is only about ${lenText(s.length / Math.max(s.legs.length, 1))} per side. Position errors that large make the outline meaningless. Indoors, or on anything under roughly 50 m, measure with a tape: switch to <b>Tape</b> in Settings, or press <b>Use tape</b>.</div>`
  const accs = m.acc.filter((a) => a != null).slice().sort((a, b) => a - b)
  if (accs.length >= 3) {
    const med = accs[Math.floor(accs.length / 2)]
    const bad = m.acc.map((a, i) => (a != null && a > Math.max(3 * med, med + 10) ? i + 1 : 0)).filter(Boolean)
    if (bad.length) html += `<div class="warn">Point ${bad.join(', ')} had much worse accuracy than the others. Re-take ${bad.length > 1 ? 'them' : 'it'} or drag ${bad.length > 1 ? 'them' : 'it'} into place.</div>`
  }
  if (acc != null && acc <= 0.1) html += `<div class="good-note">Survey-grade accuracy: average ±${accText(acc)}.</div>`
  else if (acc != null) {
    const unc = s.closed ? ` The area could be off by roughly ±${areaText(s.perimeter * acc)}.` : ''
    html += `<div class="warn">Average GPS accuracy ±${accText(acc)}.${unc}${acc > 3 ? ' Phone GPS is fine for estimates. For survey-grade work, use an RTK receiver or measure by tape and place the shape with “Place on map”.' : ''}</div>`
  }
  html += '<table>'
  s.legs.forEach((len, i) => {
    const b = ((i + 1) % n) + 1
    const brg = state.kind === 'local' ? ` · ${planarBearing(m.pts[i], m.pts[(i + 1) % n]).toFixed(1)}°` : ''
    html += `<tr><td>${i + 1} → ${b}${brg}</td><td>${lenText(len)}</td></tr>`
  })
  el.innerHTML = html + '</table>'
}

function renderPoints() {
  const crs = currentCrs()
  const [la, lb] = axisNames(crs)
  const d = decimals(crs)
  const list = $('#pointList')
  if (!state.pts.length) list.innerHTML = '<p class="hint">No points yet.</p>'
  else {
    list.innerHTML = state.pts.map((pt, i) => {
      const [a, b] = dispCoord(crs, pt.p)
      return `<div class="pt" data-i="${i}"><span class="n">${i + 1}</span>
        <input type="number" step="any" inputmode="decimal" aria-label="${la} of point ${i + 1}" value="${a.toFixed(d)}" />
        <input type="number" step="any" inputmode="decimal" aria-label="${lb} of point ${i + 1}" value="${b.toFixed(d)}" />
        <span class="acc">${pt.acc != null ? '±' + accText(pt.acc) : ''}</span>
        <button type="button" class="del" data-del="${i}" aria-label="Delete point ${i + 1}"><svg class="ic"><use href="#i-trash"/></svg></button></div>`
    }).join('') + `<p class="hint">${la} / ${lb}${state.kind === 'geo' ? ` · ${crs.label}` : ''}. Edit a value to nudge a point.</p>`
  }
  $('#formAddCoord').innerHTML = `<input type="number" step="any" inputmode="decimal" name="a" placeholder="${la}" required /><input type="number" step="any" inputmode="decimal" name="b" placeholder="${lb}" required /><button class="ghost" type="submit">Add point</button>`
}

function renderExportOptions() {
  const sel = $('#selFormat')
  const prev = sel.value
  sel.innerHTML = FORMATS[state.kind].map((f) => `<option value="${f.id}">${f.label}</option>`).join('')
  if ([...sel.options].some((o) => o.value === prev)) sel.value = prev
  $('#exportHint').textContent = state.kind === 'local'
    ? 'Tape measurements are exported in metres with no location. Use “Place on map” to give them one.'
    : `GeoJSON and KML are always WGS 84 latitude/longitude (their standards require it). Shapefile, DXF and CSV use the system chosen in Settings: ${currentCrs().label}.`
}

// ---------- sheet ----------
function setMore(open) {
  $('#more').hidden = !open
  $('#handle').setAttribute('aria-expanded', String(open))
  $('#btnMore').setAttribute('aria-expanded', String(open))
}
$('#handle').onclick = $('#btnMore').onclick = () => setMore($('#more').hidden)
$('#tabs').onclick = (e) => {
  const t = e.target.dataset.tab; if (!t) return
  for (const b of document.querySelectorAll('#tabs button')) b.classList.toggle('on', b === e.target)
  for (const p of document.querySelectorAll('.panel')) p.hidden = p.id !== `p-${t}`
}

// ---------- settings ----------
for (const c of CRS_CHOICES) $('#selCrs').add(new Option(c.label, c.id))
for (const g of GATES) $('#selGate').add(new Option(g ? `±${accText(g)} or better` : 'Off: accept any accuracy', String(g)))
$('#selCrs').value = prefs.crsId; $('#selLen').value = prefs.len; $('#selArea').value = prefs.area
$('#selAvg').value = String(prefs.avg); $('#selGate').value = String(prefs.gate)
$('#btnSettings').onclick = () => $('#dlg').showModal()
$('#selCrs').onchange = (e) => { prefs.crsId = e.target.value; persist(); render() }
$('#selLen').onchange = (e) => { prefs.len = e.target.value; persist(); render() }
$('#selArea').onchange = (e) => { prefs.area = e.target.value; persist(); render() }
$('#selAvg').onchange = (e) => { prefs.avg = Number(e.target.value); persist() }
$('#selGate').onchange = (e) => { prefs.gate = Number(e.target.value); persist(); idleAdd() }
$('#inName').oninput = (e) => { state.name = e.target.value; persist() }

function changeShape(key, value) {
  if (state[key] === value) return
  if (key === 'kind' && state.pts.length && !confirm('Switching between outdoors and tape clears the current points. Continue?')) return
  state[key] = value
  if (key === 'kind') { state.pts = []; tapMode = true; tapeOpen = false }
  persist(); render()
  if (key === 'kind' && value === 'geo') setTimeout(() => map.invalidateSize(), 0)
}
document.querySelectorAll('[data-mode]').forEach((b) => (b.onclick = () => changeShape('mode', b.dataset.mode)))
document.querySelectorAll('[data-kind]').forEach((b) => (b.onclick = () => changeShape('kind', b.dataset.kind)))

// ---------- actions ----------
$('#summary').addEventListener('click', (e) => {
  if (e.target.id === 'btnUseTape') changeShape('kind', 'local')
  if (e.target.id === 'btnImport2') openImport()
})
$('#btnAddGps').onclick = addGpsPoint
$('#gpsPill').onclick = () => (watchId === null ? startGps() : stopGps())
// compass: shows when the map is turned; tap to face north again
const northBtn = $('#btnNorth')
const syncNorth = () => { const b = map.getBearing?.() ?? 0; northBtn.hidden = Math.abs(b) < 0.5; northBtn.firstElementChild.style.transform = `rotate(${-b}deg)` }
map.on('rotate', syncNorth); map.on('moveend', syncNorth)
northBtn.onclick = () => map.setBearing(0)
$('#btnTap').onclick = () => { tapMode = !tapMode; render(); toast(tapMode ? 'Drawing is on: tap each corner on the map. Drag a point to adjust it.' : 'Drawing is off, so you can pan freely. Press Draw to add points again.', 5000) }
$('#btnTape').onclick = () => { tapeOpen = !tapeOpen; render(); if (tapeOpen) $('#legDist').focus() }
$('#btnUndo').onclick = () => { state.pts.pop(); persist(); render() }
$('#btnLocate').onclick = () => {
  startGps()
  if (lastFix) map.setView([lastFix.lat, lastFix.lon], Math.max(map.getZoom(), 18))
  else { onFix.centred = false; toast('Looking for your position…') }
}

$('#pointList').addEventListener('change', (e) => {
  const row = e.target.closest('.pt'); if (!row) return
  const vals = [...row.querySelectorAll('input')].map((i) => parseFloat(i.value))
  if (vals.some(Number.isNaN)) return render()
  state.pts[Number(row.dataset.i)] = { p: parseCoord(currentCrs(), vals), acc: null }
  persist(); render()
})
$('#pointList').addEventListener('click', (e) => {
  const b = e.target.closest('[data-del]'); if (!b) return
  state.pts.splice(Number(b.dataset.del), 1); persist(); render()
})
$('#formAddCoord').onsubmit = (e) => {
  e.preventDefault()
  const f = e.target
  const vals = [parseFloat(f.a.value), parseFloat(f.b.value)]
  if (vals.some(Number.isNaN)) return
  try { addPoint(parseCoord(currentCrs(), vals), null); f.reset() } catch { toast('Those coordinates are not valid for the selected system.') }
}

// Tape: add a side by distance (+ optional bearing, clockwise from north), on the ground.
$('#formLeg').onsubmit = (e) => {
  e.preventDefault()
  const unit = prefs.len === 'auto' ? 'm' : prefs.len
  const dist = parseFloat($('#legDist').value) * LEN[unit]
  const brgText = $('#legBrg').value.trim()
  if (!(dist >= 0)) return
  const last = state.pts[state.pts.length - 1]
  if (!last && state.kind === 'geo') return toast('Add a starting point first.')
  let lastBrg = null // bearing of the previous side
  if (state.pts.length >= 2) {
    const a = state.pts[state.pts.length - 2].p, b = last.p
    lastBrg = state.kind === 'local' ? planarBearing(a, b) : planarBearing(toCrs(resolveCrs('UTM', b), a), toCrs(resolveCrs('UTM', b), b))
  }
  const how = $('#legDir').value
  let brg
  if (how === 'bearing' || lastBrg === null) { brg = parseFloat(brgText); if (Number.isNaN(brg)) brg = lastBrg ?? 0 }
  else brg = how === 'right' ? lastBrg + 90 : how === 'left' ? lastBrg - 90 : lastBrg
  if (!last) state.pts.push({ p: [0, 0], acc: null })
  const from = state.pts[state.pts.length - 1].p
  const dx = dist * Math.sin((brg * Math.PI) / 180), dy = dist * Math.cos((brg * Math.PI) / 180)
  addPoint(state.kind === 'local' ? [from[0] + dx, from[1] + dy] : offsetLonLat(from, dx, dy), null)
  $('#legDist').value = ''; $('#legBrg').value = ''; $('#legDist').focus()
}
$('#legDir').onchange = (e) => { e.target.dataset.touched = '1'; syncLegForm() }
// The first side needs a compass bearing; after that, "turn right 90°" is the sensible default for a room.
function syncLegForm() {
  const dir = $('#legDir')
  if (state.pts.length < 2) dir.value = 'bearing'
  else if (dir.dataset.touched !== '1' && dir.value === 'bearing') dir.value = 'right'
  dir.disabled = state.pts.length < 2
  $('#legBrg').hidden = dir.value !== 'bearing'
}

// ---------- place a tape-measured shape on the map ----------
const placeDlg = $('#dlgPlace')
function placeSetup() {
  const crs = currentCrs(), [la, lb] = axes(crs), n = state.pts.length
  const opts = (skip) => Array.from({ length: n }, (_, i) => `<option value="${i}">Corner ${i + 1}</option>`).join('')
  $('#plA').innerHTML = opts(); $('#plB').innerHTML = opts(); $('#plB').value = String(Math.min(2, n - 1))
  for (const id of ['#plLa', '#plLc']) $(id).textContent = la
  for (const id of ['#plLb', '#plLd']) $(id).textContent = lb
  for (const id of ['#plAa', '#plAb', '#plBa', '#plBb', '#plDir']) $(id).value = ''
}
$('#btnPlace').onclick = () => { placeSetup(); placeDlg.showModal() }
async function placeGps(btn, ids) {
  const old = btn.textContent
  const r = await captureGps((t, s) => (btn.textContent = t))
  btn.textContent = old
  if (r.cancelled) return
  if (!r.avg) return toast(failMessage(r), 7000)
  const c = toDisp(currentCrs(), r.avg.lonlat), d = currentCrs().geographic ? 8 : 3
  $(ids[0]).value = c[0].toFixed(d); $(ids[1]).value = c[1].toFixed(d)
  toast(`GPS position set (±${accText(r.avg.acc)})`)
}
$('#plGpsA').onclick = (e) => placeGps(e.target, ['#plAa', '#plAb'])
$('#plGpsB').onclick = (e) => placeGps(e.target, ['#plBa', '#plBb'])
const readLL = (ia, ib) => {
  const a = parseFloat($(ia).value), b = parseFloat($(ib).value)
  return Number.isNaN(a) || Number.isNaN(b) ? null : fromDisp(currentCrs(), [a, b])
}
$('#formPlace').onsubmit = (e) => {
  if (e.submitter?.id !== 'plGo') return // the close button just closes
  e.preventDefault()
  const a1ll = readLL('#plAa', '#plAb')
  if (!a1ll) return toast('Enter or capture the position of corner A first.')
  const a2ll = readLL('#plBa', '#plBb')
  try {
    const local = state.pts.map((x) => x.p)
    const r = placeShape(local, { index: Number($('#plA').value), lonlat: a1ll },
      a2ll ? { a2: { index: Number($('#plB').value), lonlat: a2ll } } : { direction: $('#plDir').value.trim() === '' ? null : parseFloat($('#plDir').value) })
    state.kind = 'geo'; state.pts = r.pts.map((p) => ({ p, acc: null })); tapMode = false; tapeOpen = false
    persist(); render(); placeDlg.close()
    map.fitBounds(shapeLatLngs(), { maxZoom: 21, padding: [40, 40] })
    toast(a2ll ? `Placed. Tape and GPS differ by ${accText(Math.abs(r.mismatch))} between the two corners (${r.mismatch >= 0 ? 'GPS longer' : 'GPS shorter'}).` : 'Placed on the map. Tape distances are unchanged.', 7000)
  } catch (err) { toast(err.message) }
}

// ---------- point details, copy, move ----------
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); toast('Copied.') }
  catch { const t = Object.assign(document.createElement('textarea'), { value: text }); document.body.append(t); t.select(); document.execCommand('copy'); t.remove(); toast('Copied.') }
}
function popupNode(i) {
  const pt = state.pts[i], [lon, lat] = pt.p, crs = currentCrs()
  const div = document.createElement('div'); div.className = 'pop'
  const proj = crs.geographic ? '' : `<div>${crs.label}<br>E ${toCrs(crs, pt.p)[0].toFixed(3)} &nbsp; N ${toCrs(crs, pt.p)[1].toFixed(3)}</div>`
  div.innerHTML = `<b>Point ${i + 1}</b><div>WGS 84: ${lat.toFixed(8)}, ${lon.toFixed(8)}</div>${proj}${pt.acc != null ? `<div>±${accText(pt.acc)}</div>` : ''}
    <div class="popbtns"><button type="button">Copy</button><a target="_blank" rel="noopener" href="https://www.google.com/maps?q=${lat},${lon}">Google Maps</a></div>`
  div.querySelector('button').onclick = () => copyText(`${lat.toFixed(8)}, ${lon.toFixed(8)}`)
  return div
}
$('#btnCopy').onclick = () => {
  if (!state.pts.length) return toast('No points yet.')
  const crs = currentCrs(), [la, lb] = axes(crs)
  const rows = state.pts.map((pt, i) => {
    const [a, b] = state.kind === 'local' ? pt.p : toDisp(crs, pt.p), d = decimals(crs)
    const ll = state.kind === 'geo' ? `\t${pt.p[1].toFixed(8)}\t${pt.p[0].toFixed(8)}` : ''
    return `${i + 1}\t${a.toFixed(d)}\t${b.toFixed(d)}${ll}`
  })
  const head = state.kind === 'geo' ? `Point\t${la}\t${lb}\tLatitude (WGS 84)\tLongitude (WGS 84)` : 'Point\tX (m)\tY (m)'
  copyText(`${state.name || 'Measurement'}${state.kind === 'geo' ? ' · ' + crs.label : ''}\n${head}\n${rows.join('\n')}`)
}
// Fix a plan that is the right shape but in the wrong place: tap where point 1 really is.
function moveShapeTo(target) {
  moveMode = false; $('#btnMove').classList.remove('on')
  const [de, dn] = enuFrom(state.pts[0].p, target)
  state.pts = state.pts.map((pt) => ({ p: offsetEN(pt.p, de, dn), acc: null }))
  persist(); render()
  toast(`Moved the whole shape by ${lenText(Math.hypot(de, dn))}. Sizes and angles are unchanged.`, 6000)
}
$('#btnMove').onclick = () => {
  if (state.kind !== 'geo' || !state.pts.length) return toast('Add or import points first.')
  moveMode = !moveMode; $('#btnMove').classList.toggle('on', moveMode)
  if (moveMode) { setMore(false); toast('Tap the map where point 1 really is. The whole shape moves with it.', 8000) }
}

// ---------- find a place (name, coordinates, Google Maps link) ----------
const findDlg = $('#dlgFind'), findMark = L.layerGroup().addTo(map)
function flyTo(lat, lon, label) {
  findMark.clearLayers()
  L.circleMarker([lat, lon], { radius: 7, color: '#fff', weight: 3, fillColor: '#e11d48', fillOpacity: 1 }).bindTooltip(label || `${lat.toFixed(6)}, ${lon.toFixed(6)}`, { permanent: false }).addTo(findMark)
  map.setView([lat, lon], Math.max(map.getZoom(), 18))
}
$('#btnSearch').onclick = () => { setMore(false); $('#findResults').innerHTML = ''; findDlg.show(); $('#findText').focus() }
$('#findForm').addEventListener('submit', async (e) => {
  e.preventDefault()
  const t = $('#findText').value.trim(), out = $('#findResults')
  if (!t) return
  if (isShortMapsLink(t)) { out.innerHTML = '<div class="warn">Short Google links (maps.app.goo.gl) can’t be opened from here. Open it in Google Maps, press and hold the spot, copy the coordinates shown, and paste those.</div>'; return }
  const loc = parseLocation(t)
  if (loc) { findDlg.close(); flyTo(loc.lat, loc.lon); return toast(`Showing ${loc.lat.toFixed(6)}, ${loc.lon.toFixed(6)}. Switch to Draw and tap the corners.`, 6000) }
  out.innerHTML = '<p class="hint">Searching…</p>'
  try {
    const r = await fetch(`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=5&q=${encodeURIComponent(t)}`, { headers: { Accept: 'application/json' } })
    const hits = await r.json()
    if (!hits.length) { out.innerHTML = '<div class="warn">Nothing found. Try a bigger place name, or paste coordinates like 9.31, 42.12.</div>'; return }
    out.innerHTML = hits.map((h, i) => `<button type="button" class="find-hit" data-i="${i}">${esc(h.display_name)}</button>`).join('')
    out.onclick = (ev) => { const b = ev.target.closest('.find-hit'); if (!b) return; const h = hits[Number(b.dataset.i)]; findDlg.close(); flyTo(Number(h.lat), Number(h.lon), h.name) }
  } catch { out.innerHTML = '<div class="warn">Couldn’t reach the place search (are you offline?). Coordinates and Google Maps links still work.</div>' }
})

// ---------- import plan coordinates ----------
const impDlg = $('#dlgImport')
let impCands = [], impSel = -1, localRows = []
$('#impRef').innerHTML = '<option value="map">Where the map is now</option><option value="gps">My GPS position</option>' + CITIES.map(([n], i) => `<option value="c${i}">${n}</option>`).join('')
const km = (m) => (m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(m < 10000 ? 1 : 0)} km`)
function impRef() {
  const v = $('#impRef').value
  if (v === 'map') { const c = map.getCenter(); return [c.lng, c.lat] }
  if (v === 'gps') return lastFix ? [lastFix.lon, lastFix.lat] : null
  const c = CITIES[Number(v.slice(1))]; return [c[1], c[2]]
}
function openImport() {
  if (state.kind !== 'geo') return toast('Switch to Outdoors in Settings first.')
  previewLayer.clearLayers(); impCands = []; impSel = -1
  $('#impResults').innerHTML = ''; $('#impHint').textContent = ''; $('#impUse').disabled = true
  setMore(false); impDlg.show()
}
$('#btnImport').onclick = openImport
impDlg.addEventListener('close', () => previewLayer.clearLayers())
function showPreview(i) {
  previewLayer.clearLayers(); impSel = i; $('#impUse').disabled = false
  const ll = impCands[i].pts.map((p) => [p[1], p[0]])
  const st = { color: '#38bdf8', weight: 3, dashArray: '7 6', fillColor: '#38bdf8', fillOpacity: 0.18 }
  ;(ll.length >= 3 ? L.polygon(ll, st) : L.polyline(ll, st)).addTo(previewLayer)
  ll.forEach((p) => L.circleMarker(p, { radius: 5, color: '#fff', weight: 2, fillColor: '#0284c7', fillOpacity: 1 }).addTo(previewLayer))
  map.fitBounds(ll, { maxZoom: 20, paddingTopLeft: [40, 70], paddingBottomRight: [40, impDlg.open ? impDlg.offsetHeight + 10 : 40] })
}
$('#impFind').onclick = () => {
  const { rows, bad } = parseCoordinates($('#impText').value)
  if (rows.length < 2) return toast('Paste at least two points, one per line.')
  const ref = impRef()
  if (!ref) return toast('Turn GPS on first, or pick a place from the list.')
  impCands = findCandidates(rows, ref)
  const out = $('#impResults')
  const seen = `I read ${rows.length} points; the first is ${rows[0].a}, ${rows[0].b}.`
  if (!impCands.length) {
    out.innerHTML = `<div class="warn">${seen} None of the systems I tried put these inside Ethiopia. If the plan uses a local grid (small numbers, or a city grid), import it as a shape and place it on the map by hand; otherwise check for a missing digit.</div><button id="impLocal" type="button" class="ghost">Import as a local plan (metres)</button>`
    $('#impUse').disabled = true; localRows = rows; return
  }
  localRows = rows
  const where = $('#impRef').selectedOptions[0].text.toLowerCase()
  out.innerHTML = impCands.slice(0, 8).map((c, i) => `<label class="cand"><input type="radio" name="cand" value="${i}" ${i === 0 ? 'checked' : ''}><span><b>${esc(c.label)}</b><small>${km(c.dist)} from ${esc(where)}${i ? ` · ${km(geoDistance(impCands[0].centre, c.centre))} from the first option` : ''}</small></span></label>`).join('')
  $('#impHint').textContent = `${bad.length ? `${bad.length} line${bad.length > 1 ? 's' : ''} skipped. ` : ''}Pick the option that sits on the parcel in the imagery. Two options about 230 m apart are the same numbers read as WGS 84 versus Adindan; only the imagery can tell you which is right.`
  showPreview(0)
}
$('#impResults').addEventListener('click', (e) => {
  if (e.target.id !== 'impLocal') return
  const loc = asLocalPlan(localRows); if (!loc) return
  if (state.pts.length && !confirm('Replace the points you have now with the imported ones?')) return
  state.kind = 'local'; state.pts = loc.map((p) => ({ p, acc: null })); state.mode = loc.length >= 3 ? 'area' : 'line'
  tapMode = false; tapeOpen = false; persist(); impDlg.close(); render()
  toast('Imported as a local plan. Sizes are right; now press “Place on map” and give it one or two real corners.', 9000)
})
$('#impResults').addEventListener('change', (e) => { if (e.target.name === 'cand') showPreview(Number(e.target.value)) })
$('#impUse').onclick = () => {
  const c = impCands[impSel]; if (!c) return
  if (state.pts.length && !confirm('Replace the points you have now with the imported ones?')) return
  state.kind = 'geo'; state.pts = c.pts.map((p) => ({ p, acc: null })); state.mode = c.pts.length >= 3 ? 'area' : 'line'
  tapMode = false; tapeOpen = false
  persist(); impDlg.close(); render()
  map.fitBounds(shapeLatLngs(), { maxZoom: 20, padding: [40, 40] })
  toast(`Imported ${c.pts.length} points as ${c.label}. If the shape sits in the wrong place on the imagery, use “Move whole shape”.`, 9000)
}

// ---------- export ----------
async function deliver(share) {
  const m = meas()
  if (m.pts.length < 2 || (state.mode === 'area' && m.pts.length < 3)) return toast('Add more points first.')
  const out = buildExport($('#selFormat').value, m, summarize(m), state.kind === 'geo' ? currentCrs() : null)
  const file = new File([out.data], out.filename, { type: out.mime })
  if (share && navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: m.name }); return } catch (e) { if (e.name === 'AbortError') return }
  }
  download(file)
  toast(`Saved ${out.filename}`)
}
function download(file) {
  const url = URL.createObjectURL(file)
  const a = Object.assign(document.createElement('a'), { href: url, download: file.name })
  document.body.append(a); a.click(); a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 5000)
}
$('#btnDownload').onclick = () => deliver(false)
$('#btnShare').onclick = () => deliver(true)

// ---------- saved parcels stay on the map ----------
const savedLayer = L.layerGroup().addTo(map)
function drawSaved() {
  savedLayer.clearLayers()
  for (const it of loadSaved()) {
    if (it.kind !== 'geo' || it.pts.length < 2) continue
    const ll = it.pts.map((x) => [x.p[1], x.p[0]])
    const st = { color: '#f59e0b', weight: 2, dashArray: '5 5', fillColor: '#f59e0b', fillOpacity: 0.12, interactive: false } // taps pass through to the map
    const shape = it.mode === 'area' && ll.length >= 3 ? L.polygon(ll, st) : L.polyline(ll, st)
    shape.addTo(savedLayer)
    if (it.name) shape.bindTooltip(esc(it.name), { permanent: true, direction: 'center', className: 'seg-label' })
  }
}
$('#btnFinish').onclick = () => {
  const items = loadSaved()
  const name = state.name?.trim() || `Parcel ${items.length + 1}`
  items.unshift({ ...JSON.parse(JSON.stringify(state)), name, savedAt: Date.now() })
  localStorage.setItem('fm.saved', JSON.stringify(items))
  const { kind, mode } = state
  state = { ...fresh(), kind, mode }; tapMode = true; tapeOpen = false
  persist(); renderSaved(); render()
  toast(`Saved as “${name}”. Draw the next one. All saved parcels stay on the map, and “Saved” lists them.`, 6000)
}

// ---------- saved measurements ----------
const loadSaved = () => JSON.parse(localStorage.getItem('fm.saved') || '[]')
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
function renderSaved() {
  const items = loadSaved()
  $('#savedList').innerHTML = items.length ? items.map((it, i) => {
    const s = summarize({ kind: it.kind, mode: it.mode, pts: it.pts.map((x) => x.p) })
    return `<div class="saved"><div class="t"><strong>${esc(it.name || 'Untitled')}</strong><small>${s.closed ? areaText(s.area) : lenText(s.length)} · ${new Date(it.savedAt).toLocaleString()}</small></div>
      <button type="button" class="open" data-load="${i}">Open</button><button type="button" class="del" data-rm="${i}" aria-label="Delete"><svg class="ic"><use href="#i-trash"/></svg></button></div>`
  }).join('') : '<p class="hint">Nothing saved yet.</p>'
}
$('#btnSave').onclick = () => {
  if (!state.pts.length) return toast('Nothing to save yet.')
  const items = loadSaved()
  items.unshift({ ...JSON.parse(JSON.stringify(state)), savedAt: Date.now() })
  localStorage.setItem('fm.saved', JSON.stringify(items))
  renderSaved(); toast('Saved on this device.')
}
$('#btnNew').onclick = () => {
  if (state.pts.length && !confirm('Start a new measurement? Save the current one first if you need it.')) return
  state = fresh(); tapMode = true; tapeOpen = false; persist(); render()
}
$('#savedList').onclick = (e) => {
  const items = loadSaved()
  const load = e.target.closest('[data-load]'), rm = e.target.closest('[data-rm]')
  if (load) {
    const { savedAt, ...rest } = items[Number(load.dataset.load)]
    state = { ...fresh(), ...rest }; persist(); render()
    if (state.kind === 'geo' && state.pts.length) map.fitBounds(shapeLatLngs(), { maxZoom: 21, padding: [40, 40] })
    setMore(false)
  } else if (rm) {
    if (!confirm('Delete this saved measurement?')) return
    items.splice(Number(rm.dataset.rm), 1)
    localStorage.setItem('fm.saved', JSON.stringify(items)); renderSaved()
  }
}
$('#btnBackup').onclick = () => {
  const body = JSON.stringify({ app: 'field-measure', version: 1, exportedAt: new Date().toISOString(), saved: loadSaved(), current: state }, null, 2)
  download(new File([body], `field-measure-backup-${new Date().toISOString().slice(0, 10)}.json`, { type: 'application/json' }))
}
$('#btnRestore').onclick = () => $('#fileRestore').click()
$('#fileRestore').onchange = async (e) => {
  const f = e.target.files[0]; e.target.value = ''
  if (!f) return
  try {
    const data = JSON.parse(await f.text())
    if (data.app !== 'field-measure' || !Array.isArray(data.saved)) throw new Error('not a backup')
    const ok = data.saved.filter((it) => Array.isArray(it?.pts) && ['geo', 'local'].includes(it.kind) && ['area', 'line'].includes(it.mode))
    const have = new Set(loadSaved().map((it) => it.savedAt))
    const merged = [...loadSaved(), ...ok.filter((it) => !have.has(it.savedAt))].sort((a, b) => b.savedAt - a.savedAt)
    localStorage.setItem('fm.saved', JSON.stringify(merged)); renderSaved()
    toast(`Restored ${ok.length} measurement${ok.length === 1 ? '' : 's'}.`)
  } catch { toast('That file is not a Field Measure backup.') }
}

render(); renderSaved(); setPill('GPS off')
if (state.kind === 'geo' && state.pts.length) map.fitBounds(shapeLatLngs(), { maxZoom: 21, padding: [40, 40] })
if (import.meta.env.PROD && 'serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {})

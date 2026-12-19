import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import './style.css'
import { summarize, averageFixes, planarBearing } from './geo.js'
import { CRS_CHOICES, resolveCrs, toCrs, fromCrs, offsetLonLat } from './crs.js'
import { buildExport, FORMATS } from './exporters.js'

const $ = (s) => document.querySelector(s)
const LEN = { m: 1, km: 1000, ft: 0.3048 }
const AREA = { m2: 1, ha: 1e4, acre: 4046.8564224, ft2: 0.09290304, km2: 1e6 }
const AREA_LABEL = { m2: 'm²', ha: 'ha', acre: 'acres', ft2: 'ft²', km2: 'km²' }

// ---------- state ----------
const fresh = () => ({ name: '', kind: 'geo', mode: 'area', pts: [] })
let state = fresh() // pts: [{ p: [x,y], acc: number|null }]
const savedPrefs = JSON.parse(localStorage.getItem('fm.prefs') || '{}')
const prefs = { crsId: 'UTM', len: 'auto', area: 'auto', avg: 5, ...savedPrefs }
if (savedPrefs.v !== 2) { prefs.len = 'auto'; prefs.area = 'auto'; prefs.v = 2 } // v2: units default to automatic
try { state = { ...fresh(), ...JSON.parse(localStorage.getItem('fm.current') || '{}') } } catch { /* start fresh */ }
const persist = () => {
  localStorage.setItem('fm.current', JSON.stringify(state))
  localStorage.setItem('fm.prefs', JSON.stringify(prefs))
}
let tapMode = false, tapeOpen = false

const meas = () => ({ name: state.name || 'Measurement', kind: state.kind, mode: state.mode, pts: state.pts.map((x) => x.p), acc: state.pts.map((x) => x.acc) })
const currentCrs = () => resolveCrs(prefs.crsId, state.pts[0]?.p ?? [map.getCenter().lng, map.getCenter().lat])

function toast(msg, ms = 3500) {
  const t = $('#toast')
  t.textContent = msg; t.hidden = false
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), ms)
}

// ---------- map ----------
const map = L.map('map', { zoomControl: false, attributionControl: true }).setView([9.03, 38.74], 6)
const sat = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19, attribution: 'Imagery © Esri' })
const street = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' })
sat.addTo(map)
L.control.layers({ Satellite: sat, Streets: street }, null, { position: 'topright' }).addTo(map)
L.control.zoom({ position: 'topright' }).addTo(map)
L.control.scale({ imperial: false, position: 'bottomright' }).addTo(map)
const shapeLayer = L.layerGroup().addTo(map)
const gpsLayer = L.layerGroup().addTo(map)
new ResizeObserver(() => map.invalidateSize()).observe($('#stage')) // the sheet grows and shrinks

map.on('click', (e) => { if (tapMode && state.kind === 'geo') addPoint([e.latlng.lng, e.latlng.lat], null) })

function addPoint(p, acc) {
  state.pts.push({ p, acc })
  navigator.vibrate?.(25)
  persist(); render()
}

// ---------- GPS ----------
let watchId = null, lastFix = null, collecting = null, wakeLock = null

function setPill(text, cls) { const el = $('#gpsPill'); el.textContent = text; el.className = `pill ${cls ?? ''}` }
const accClass = (a) => (a <= 5 ? 'good' : a <= 15 ? 'ok' : 'poor')

function startGps() {
  if (watchId !== null) return
  if (!navigator.geolocation) return toast('This browser has no GPS access.')
  setPill('GPS: searching…', 'wait')
  watchId = navigator.geolocation.watchPosition(onFix, onGpsError, { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 })
  navigator.wakeLock?.request('screen').then((l) => (wakeLock = l)).catch(() => {})
}
function stopGps() {
  if (watchId === null) return
  navigator.geolocation.clearWatch(watchId)
  watchId = null; lastFix = null; gpsLayer.clearLayers()
  wakeLock?.release().catch(() => {}); wakeLock = null
  setPill('GPS off')
}
function onFix(pos) {
  const { longitude: lon, latitude: lat, accuracy: acc } = pos.coords
  lastFix = { lon, lat, acc, t: pos.timestamp }
  if (collecting) collecting.push(lastFix)
  setPill(`GPS ±${acc.toFixed(1)} m`, accClass(acc))
  gpsLayer.clearLayers()
  L.circle([lat, lon], { radius: acc, color: '#2563eb', weight: 1, fillOpacity: 0.12 }).addTo(gpsLayer)
  L.circleMarker([lat, lon], { radius: 6, color: '#fff', weight: 2, fillColor: '#2563eb', fillOpacity: 1 }).addTo(gpsLayer)
  if (!onFix.centred && !state.pts.length) { map.setView([lat, lon], 18); onFix.centred = true }
}
function onGpsError(err) {
  const why = { 1: 'Location permission was denied. Allow it in the browser/site settings.', 2: 'Position unavailable. Try outdoors.', 3: 'GPS timed out. Try again outdoors.' }
  toast(why[err.code] ?? err.message)
  if (err.code === 1) { watchId = null; setPill('GPS off') }
}

async function addGpsPoint() {
  if (state.kind !== 'geo' || collecting) return
  startGps()
  const btn = $('#btnAddGps')
  const secs = Number(prefs.avg)
  collecting = []
  const t0 = Date.now()
  const tick = setInterval(() => {
    const left = Math.max(0, secs - (Date.now() - t0) / 1000)
    btn.textContent = collecting.length ? `Hold still… ${left.toFixed(0)} s` : 'Waiting for GPS…'
  }, 200)
  btn.disabled = true
  await new Promise((r) => setTimeout(r, secs * 1000))
  const deadline = Date.now() + 30000 // if no fix has arrived yet, keep waiting for the first one
  while (!collecting.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 300))
  clearInterval(tick)
  const fixes = collecting; collecting = null
  btn.disabled = false; btn.textContent = 'Add point'
  const avg = averageFixes(fixes)
  if (!avg) return toast('No GPS fix received. Check location permission and try outdoors.')
  addPoint(avg.lonlat, avg.acc)
  toast(`Point ${state.pts.length} added (±${avg.acc.toFixed(1)} m)`)
}

// ---------- display helpers ----------
const fmt = (v, d) => v.toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d })
function lenText(m) {
  const u = prefs.len === 'auto' ? (m >= 1000 ? 'km' : 'm') : prefs.len
  const v = m / LEN[u]
  return `${fmt(v, v < 10 ? 3 : 2)} ${u}`
}
function areaText(m2) {
  const u = prefs.area === 'auto' ? (m2 < 1e4 ? 'm2' : m2 < 1e7 ? 'ha' : 'km2') : prefs.area
  const v = m2 / AREA[u]
  return `${fmt(v, v < 1 ? 4 : v < 100 ? 2 : 1)} ${AREA_LABEL[u]}`
}

function dispCoord(crs, p) {
  if (state.kind === 'local') return p
  const c = toCrs(crs, p)
  return crs.geographic ? [c[1], c[0]] : c
}
function parseCoord(crs, vals) {
  if (state.kind === 'local') return vals
  return crs.geographic ? [vals[1], vals[0]] : fromCrs(crs, vals)
}
const decimals = (crs) => (state.kind === 'local' ? 3 : crs.geographic ? 7 : 3)
const axisNames = (crs) => (state.kind === 'local' ? ['X (m)', 'Y (m)'] : crs.geographic ? ['Latitude', 'Longitude'] : ['Easting', 'Northing'])

// ---------- rendering ----------
function render() {
  const local = state.kind === 'local'
  $('#map').hidden = local
  $('#sketch').hidden = !local
  $('#btnLocate').hidden = local
  for (const id of ['#btnAddGps', '#btnTap', '#btnTape']) $(id).hidden = local
  $('#formLeg').hidden = !(local || tapeOpen)
  $('#actions').classList.toggle('local', local)
  if (local) renderSketch(); else renderMap()
  renderSummary()
  renderDetails()
  renderPoints()
  renderExportOptions()
  for (const b of document.querySelectorAll('[data-mode]')) b.classList.toggle('on', b.dataset.mode === state.mode)
  for (const b of document.querySelectorAll('[data-kind]')) b.classList.toggle('on', b.dataset.kind === state.kind)
  $('#btnTap').classList.toggle('on', tapMode)
  $('#btnTape').classList.toggle('on', tapeOpen)
  $('#btnUndo').disabled = !state.pts.length
  if ($('#inName') !== document.activeElement) $('#inName').value = state.name
}

const shapeLatLngs = () => state.pts.map(({ p }) => [p[1], p[0]])

function renderMap() {
  shapeLayer.clearLayers()
  const ll = shapeLatLngs()
  const style = { color: '#facc15', weight: 3, fillColor: '#facc15', fillOpacity: 0.2 }
  if (state.mode === 'area' && ll.length >= 3) L.polygon(ll, style).addTo(shapeLayer)
  else if (ll.length >= 2) L.polyline(ll, style).addTo(shapeLayer)
  state.pts.forEach((pt, i) => {
    const mk = L.marker([pt.p[1], pt.p[0]], { draggable: true, icon: L.divIcon({ className: '', html: `<div class="vtx">${i + 1}</div>`, iconSize: [26, 26], iconAnchor: [13, 13] }) })
    mk.on('drag', (e) => { pt.p = [e.latlng.lng, e.latlng.lat]; pt.acc = null; liveShape() })
    mk.on('dragend', () => { persist(); render() })
    mk.addTo(shapeLayer)
  })
}
// While dragging, only redraw the outline and numbers (rebuilding markers would drop the drag).
function liveShape() {
  shapeLayer.eachLayer((l) => { if (l.setLatLngs) l.setLatLngs(shapeLatLngs()) })
  renderSummary()
}

function renderSketch() {
  const pts = state.pts.map((x) => x.p)
  const host = $('#sketch')
  if (!pts.length) { host.innerHTML = '<p class="hint" style="padding:16px">Type a distance below and press “Add side” to start drawing. The first side goes north unless you give a bearing.</p>'; return }
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1])
  const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys)
  const w = Math.max(maxX - minX, 0.01), h = Math.max(maxY - minY, 0.01), pad = Math.max(w, h) * 0.18
  const r = Math.max(w, h) * 0.025
  const P = pts.map(([x, y]) => `${x},${-y}`)
  const shape = state.mode === 'area' && pts.length >= 3
    ? `<polygon points="${P.join(' ')}" fill="#16653433" stroke="#166534" stroke-width="${r * 0.5}"/>`
    : `<polyline points="${P.join(' ')}" fill="none" stroke="#166534" stroke-width="${r * 0.5}"/>`
  const dots = pts.map(([x, y], i) => `<circle cx="${x}" cy="${-y}" r="${r}" fill="#166534"/><text x="${x + r * 1.4}" y="${-y - r * 1.4}" font-size="${r * 2.2}" fill="#14201a">${i + 1}</text>`).join('')
  host.innerHTML = `<svg viewBox="${minX - pad} ${-maxY - pad} ${w + 2 * pad} ${h + 2 * pad}" preserveAspectRatio="xMidYMid meet">${shape}${dots}</svg>`
}

const meanAccuracy = (m) => {
  const a = m.acc.filter((x) => x != null)
  return a.length ? a.reduce((s, v) => s + v, 0) / a.length : null
}

// The always-visible result: one number, one line, at most one status.
function renderSummary() {
  const m = meas(), n = m.pts.length, el = $('#summary')
  if (n < 2) {
    el.innerHTML = `<div class="tip">${n === 0
      ? (state.kind === 'geo' ? 'Stand at the first corner and press <b>Add point</b>, walk to the next corner and repeat.' : 'Type the first side’s distance, then press <b>Add side</b>.')
      : (state.kind === 'geo' ? 'Point 1 saved. Walk to the next corner and add another.' : 'Add the next side.')}</div>`
    return
  }
  const s = summarize(m)
  const acc = state.kind === 'geo' ? meanAccuracy(m) : null
  const accHtml = acc != null ? ` · <span class="acc ${accClass(acc)}">GPS ±${acc.toFixed(1)} m</span>` : ''
  let html
  if (s.closed) {
    const alt = prefs.area === 'auto' && s.area >= 1e4 && s.area < 1e7 ?` · ${fmt(s.area, 0)} m²` : ''
    html = `<div class="big-num">${areaText(s.area)}</div><div class="sub">Perimeter ${lenText(s.perimeter)}${alt} · ${n} corners${accHtml}</div>`
  } else if (state.mode === 'area') {
    html = `<div class="big-num">${lenText(s.length)}</div><div class="sub">${n} points. Add ${3 - n} more for an area${accHtml}</div>`
  } else {
    html = `<div class="big-num">${lenText(s.length)}</div><div class="sub">${n} points${accHtml}</div>`
  }
  if (s.intersects) html += '<div class="sub bad">Outline crosses itself: area is not meaningful.</div>'
  el.innerHTML = html
}

// The longer explanation, only when you open the details.
function renderDetails() {
  const m = meas(), n = m.pts.length, el = $('#detailsBody')
  if (n < 2) { el.innerHTML = '<p class="hint">Add points to see each side and the accuracy notes.</p>'; return }
  const s = summarize(m)
  const acc = state.kind === 'geo' ? meanAccuracy(m) : null
  let html = ''
  if (s.intersects) html += '<div class="warn">The outline crosses itself, so the area is not meaningful. Check the point order or drag a point.</div>'
  if (acc != null) {
    const unc = s.closed ? ` The area could be off by roughly ±${areaText(s.perimeter * acc)}.` : ''
    html += `<div class="warn">Average GPS accuracy ±${acc.toFixed(1)} m.${unc}${acc > 3 ? ' Phone GPS is fine for estimates; use an RTK receiver or a tape for survey-grade work.' : ''}</div>`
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
        <span class="acc">${pt.acc != null ? '±' + pt.acc.toFixed(1) + ' m' : ''}</span>
        <button type="button" class="danger" data-del="${i}" aria-label="Delete point ${i + 1}">✕</button></div>`
    }).join('') + `<p class="hint">${la} / ${lb}${state.kind === 'geo' ? ` · ${crs.label}` : ''}. Edit a value to nudge a point.</p>`
  }
  $('#formAddCoord').innerHTML = `<input type="number" step="any" inputmode="decimal" name="a" placeholder="${la}" required /><input type="number" step="any" inputmode="decimal" name="b" placeholder="${lb}" required /><button type="submit">Add point</button>`
}

function renderExportOptions() {
  const sel = $('#selFormat')
  const prev = sel.value
  sel.innerHTML = FORMATS[state.kind].map((f) => `<option value="${f.id}">${f.label}</option>`).join('')
  if ([...sel.options].some((o) => o.value === prev)) sel.value = prev
  $('#exportHint').textContent = state.kind === 'local'
    ? 'Tape measurements are exported in metres with no location.'
    : `GeoJSON and KML are always WGS 84 latitude/longitude (their standards require it). Shapefile, DXF and CSV use the system chosen in Settings: ${currentCrs().label}.`
}

// ---------- sheet ----------
function setMore(open) {
  $('#more').hidden = !open
  $('#handle').setAttribute('aria-expanded', String(open))
}
$('#handle').onclick = () => setMore($('#more').hidden)
$('#tabs').onclick = (e) => {
  const t = e.target.dataset.tab; if (!t) return
  for (const b of document.querySelectorAll('#tabs button')) b.classList.toggle('on', b === e.target)
  for (const p of document.querySelectorAll('.panel')) p.hidden = p.id !== `p-${t}`
}

// ---------- settings ----------
for (const c of CRS_CHOICES) $('#selCrs').add(new Option(c.label, c.id))
$('#selCrs').value = prefs.crsId; $('#selLen').value = prefs.len; $('#selArea').value = prefs.area; $('#selAvg').value = String(prefs.avg)
$('#btnSettings').onclick = () => $('#dlg').showModal()
$('#selCrs').onchange = (e) => { prefs.crsId = e.target.value; persist(); render() }
$('#selLen').onchange = (e) => { prefs.len = e.target.value; persist(); render() }
$('#selArea').onchange = (e) => { prefs.area = e.target.value; persist(); render() }
$('#selAvg').onchange = (e) => { prefs.avg = Number(e.target.value); persist() }
$('#inName').oninput = (e) => { state.name = e.target.value; persist() }

function changeShape(key, value) {
  if (state[key] === value) return
  if (key === 'kind' && state.pts.length && !confirm('Switching between outdoors and tape clears the current points. Continue?')) return
  state[key] = value
  if (key === 'kind') { state.pts = []; tapMode = false; tapeOpen = false }
  persist(); render()
  if (key === 'kind' && value === 'geo') setTimeout(() => map.invalidateSize(), 0)
}
document.querySelectorAll('[data-mode]').forEach((b) => (b.onclick = () => changeShape('mode', b.dataset.mode)))
document.querySelectorAll('[data-kind]').forEach((b) => (b.onclick = () => changeShape('kind', b.dataset.kind)))

// ---------- actions ----------
$('#btnAddGps').onclick = addGpsPoint
$('#gpsPill').onclick = () => (watchId === null ? startGps() : stopGps())
$('#btnTap').onclick = () => { tapMode = !tapMode; render(); if (tapMode) toast('Tap the map to add a point. Drag a point to adjust it.') }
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
  const i = e.target.dataset.del; if (i === undefined) return
  state.pts.splice(Number(i), 1); persist(); render()
})
$('#formAddCoord').onsubmit = (e) => {
  e.preventDefault()
  const f = e.target
  const vals = [parseFloat(f.a.value), parseFloat(f.b.value)]
  if (vals.some(Number.isNaN)) return
  try { addPoint(parseCoord(currentCrs(), vals), null); f.reset() } catch { toast('Those coordinates are not valid for the selected system.') }
}

// Tape: add a side by distance (+ optional bearing, clockwise from north).
$('#formLeg').onsubmit = (e) => {
  e.preventDefault()
  const unit = prefs.len === 'auto' ? 'm' : prefs.len
  const dist = parseFloat($('#legDist').value) * LEN[unit]
  const brgText = $('#legBrg').value.trim()
  if (!(dist >= 0)) return
  const last = state.pts[state.pts.length - 1]
  if (!last && state.kind === 'geo') return toast('Add a starting point first.')
  let brg
  if (brgText !== '') brg = parseFloat(brgText)
  else if (state.pts.length >= 2) {
    const a = state.pts[state.pts.length - 2].p, b = last.p
    brg = state.kind === 'local' ? planarBearing(a, b) : planarBearing(toCrs(resolveCrs('UTM', b), a), toCrs(resolveCrs('UTM', b), b))
  } else brg = 0
  if (!last) state.pts.push({ p: [0, 0], acc: null })
  const from = state.pts[state.pts.length - 1].p
  const dx = dist * Math.sin((brg * Math.PI) / 180), dy = dist * Math.cos((brg * Math.PI) / 180)
  addPoint(state.kind === 'local' ? [from[0] + dx, from[1] + dy] : offsetLonLat(from, dx, dy), null)
  $('#legDist').value = ''; $('#legBrg').value = ''; $('#legDist').focus()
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
  const url = URL.createObjectURL(file)
  const a = Object.assign(document.createElement('a'), { href: url, download: out.filename })
  document.body.append(a); a.click(); a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 5000)
  toast(`Saved ${out.filename}`)
}
$('#btnDownload').onclick = () => deliver(false)
$('#btnShare').onclick = () => deliver(true)

// ---------- saved measurements ----------
const loadSaved = () => JSON.parse(localStorage.getItem('fm.saved') || '[]')
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
function renderSaved() {
  const items = loadSaved()
  $('#savedList').innerHTML = items.length ? items.map((it, i) => {
    const s = summarize({ kind: it.kind, mode: it.mode, pts: it.pts.map((x) => x.p) })
    return `<div class="saved"><div class="t"><strong>${esc(it.name || 'Untitled')}</strong><small>${s.closed ? areaText(s.area) : lenText(s.length)} · ${new Date(it.savedAt).toLocaleString()}</small></div>
      <button type="button" data-load="${i}">Open</button><button type="button" class="danger" data-rm="${i}" aria-label="Delete">✕</button></div>`
  }).join('') : '<p class="hint">Nothing saved yet. Saved items stay on this device until you clear browser data, so export what matters.</p>'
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
  state = fresh(); tapMode = false; tapeOpen = false; persist(); render()
}
$('#savedList').onclick = (e) => {
  const items = loadSaved()
  if (e.target.dataset.load !== undefined) {
    const { savedAt, ...rest } = items[Number(e.target.dataset.load)]
    state = { ...fresh(), ...rest }; persist(); render()
    if (state.kind === 'geo' && state.pts.length) map.fitBounds(shapeLatLngs(), { maxZoom: 19, padding: [30, 30] })
    setMore(false)
  } else if (e.target.dataset.rm !== undefined) {
    if (!confirm('Delete this saved measurement?')) return
    items.splice(Number(e.target.dataset.rm), 1)
    localStorage.setItem('fm.saved', JSON.stringify(items)); renderSaved()
  }
}

render(); renderSaved()
if (state.kind === 'geo' && state.pts.length) map.fitBounds(shapeLatLngs(), { maxZoom: 19, padding: [30, 30] })
if (import.meta.env.PROD && 'serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {})

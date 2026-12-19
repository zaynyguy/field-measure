// Renders icon-192.png / icon-512.png (no dependencies): green square, white polygon + corner dots.
import { writeFileSync } from 'node:fs'
import { deflateSync } from 'node:zlib'

function crc32(buf) {
  let c, crc = -1
  for (let n = 0; n < buf.length; n++) { c = (crc ^ buf[n]) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crc = (crc >>> 8) ^ c }
  return (crc ^ -1) >>> 0
}
const chunk = (type, data) => {
  const b = Buffer.alloc(12 + data.length)
  b.writeUInt32BE(data.length, 0); b.write(type, 4); data.copy(b, 8)
  b.writeUInt32BE(crc32(b.subarray(4, 8 + data.length)), 8 + data.length)
  return b
}
const V = [[130, 370], [190, 140], [380, 110], [400, 320]]
const segDist = (px, py, [ax, ay], [bx, by]) => {
  const dx = bx - ax, dy = by - ay, t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
  return Math.hypot(px - ax - t * dx, py - ay - t * dy)
}
function render(size) {
  const s = size / 512, raw = Buffer.alloc((size * 4 + 1) * size)
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0
    for (let x = 0; x < size; x++) {
      const px = x / s, py = y / s
      let on = false
      for (let i = 0; i < 4; i++) {
        if (Math.hypot(px - V[i][0], py - V[i][1]) < 30) on = true
        if (segDist(px, py, V[i], V[(i + 1) % 4]) < 9) on = true
      }
      const o = y * (size * 4 + 1) + 1 + x * 4
      raw[o] = on ? 255 : 0x14; raw[o + 1] = on ? 255 : 0x53; raw[o + 2] = on ? 255 : 0x2d; raw[o + 3] = 255
    }
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}
for (const n of [192, 512]) writeFileSync(new URL(`../public/icon-${n}.png`, import.meta.url), render(n))
console.log('icons written')

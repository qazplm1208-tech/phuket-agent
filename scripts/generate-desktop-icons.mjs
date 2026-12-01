import { mkdirSync, writeFileSync } from 'node:fs';
import { crc32, deflateSync } from 'node:zlib';

const out = new URL('../electron/', import.meta.url);
const stops = [[0x0f, 0x76, 0x6e], [0x14, 0xb8, 0xa6], [0x2d, 0xd4, 0xbf]];
const nodes = [[16, 7], [8, 21], [24, 21]];
function glyph(x, y) {
  const dx = x - 16, dy = y - 15.5;
  // Hexagonal hub, three round terminals and a negative-space center.
  if (Math.abs(dx) < 3.7 && Math.abs(dy) + Math.abs(dx) * 0.577 < 4.25) return dx * dx + dy * dy > 1.8;
  for (const [nx, ny] of nodes) {
    if ((x - nx) ** 2 + (y - ny) ** 2 < 5.4) return true;
    const vx = nx - 16, vy = ny - 15.5;
    const t = (dx * vx + dy * vy) / (vx * vx + vy * vy);
    if (t > 0 && t < 1 && (dx - t * vx) ** 2 + (dy - t * vy) ** 2 < 1.15) return true;
  }
  return false;
}
function chunk(name, data) {
  const bytes = Buffer.alloc(12 + data.length);
  bytes.writeUInt32BE(data.length); bytes.write(name, 4, 'ascii'); data.copy(bytes, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
  return bytes;
}
function render(size, mode = 'app') {
  const template = mode === 'template';
  const samples = size > 256 ? 2 : size > 64 ? 3 : 6;
  const stride = 1 + 4 * size, raw = Buffer.alloc(stride * size);
  const scale = mode === 'mac' ? 0.86 : template ? 1.25 : 1;
  for (let row = 0; row < size; row++) for (let col = 0; col < size; col++) {
    let solid = 0, ink = 0;
    for (let sy = 0; sy < samples; sy++) for (let sx = 0; sx < samples; sx++) {
      const x = ((col + (sx + 0.5) / samples) / size * 32 - 16) / scale + 16;
      const y = ((row + (sy + 0.5) / samples) / size * 32 - 16) / scale + 16;
      const cornerX = Math.max(8 - x, 0, x - 24), cornerY = Math.max(8 - y, 0, y - 24);
      if (!template && cornerX * cornerX + cornerY * cornerY > 49) continue;
      const mark = glyph(x, y);
      if (!template || mark) solid++;
      if (mark) ink++;
    }
    if (!solid) continue;
    const offset = row * stride + 1 + col * 4, t = (col + row) / (size - 1), a = t > 1 ? 1 : 0;
    for (let c = 0; !template && c < 3; c++) {
      const shade = stops[a][c] + (stops[a + 1][c] - stops[a][c]) * (t - a);
      raw[offset + c] = Math.round(shade + (255 - shade) * ink / solid);
    }
    raw[offset + 3] = Math.round(255 * solid / samples ** 2);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}
const sizes = [16, 24, 32, 48, 64, 128, 256], images = sizes.map(size => render(size));
const directory = Buffer.alloc(6 + 16 * sizes.length);
directory.writeUInt16LE(1, 2); directory.writeUInt16LE(sizes.length, 4);
let offset = directory.length;
sizes.forEach((size, i) => {
  const entry = 6 + 16 * i;
  directory[entry] = directory[entry + 1] = size % 256;
  directory.writeUInt16LE(1, entry + 4); directory.writeUInt16LE(32, entry + 6);
  directory.writeUInt32LE(images[i].length, entry + 8); directory.writeUInt32LE(offset, entry + 12);
  offset += images[i].length;
});
mkdirSync(out, { recursive: true });
for (const [name, image] of [
  ['icon.png', render(512)], ['icon.ico', Buffer.concat([directory, ...images])], ['icon-mac.png', render(1024, 'mac')],
  ['tray-icon.png', images[sizes.indexOf(32)]], ['trayTemplate.png', render(18, 'template')], ['trayTemplate@2x.png', render(36, 'template')],
]) writeFileSync(new URL(name, out), image);

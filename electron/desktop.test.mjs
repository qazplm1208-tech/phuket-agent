import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { crc32, inflateSync } from 'node:zlib';
import { backendURL, selectUiURL } from './backend.mjs';

const asset = name => readFileSync(new URL(name, import.meta.url));
function verifyPng(bytes, size, template = false) {
  assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  const payload = [];
  let offset = 8, ended = false;
  while (offset < bytes.length) {
    const length = bytes.readUInt32BE(offset), end = offset + 8 + length;
    const type = bytes.toString('ascii', offset + 4, offset + 8), data = bytes.subarray(offset + 8, end);
    assert.equal(crc32(bytes.subarray(offset + 4, end)), bytes.readUInt32BE(end));
    if (type === 'IHDR') {
      assert.equal(data.readUInt32BE(), size); assert.equal(data.readUInt32BE(4), size);
      assert.deepEqual([...data.subarray(8)], [8, 6, 0, 0, 0]);
    }
    if (type === 'IDAT') payload.push(data);
    if (type === 'IEND') { ended = true; assert.equal(end + 4, bytes.length); }
    offset = end + 4;
  }
  assert.ok(ended);
  const raw = inflateSync(Buffer.concat(payload)), stride = size * 4 + 1;
  assert.equal(raw.length, stride * size);
  let opaque = false, clear = false, teal = false;
  for (let row = 0; row < size; row++) {
    assert.equal(raw[row * stride], 0);
    for (let x = 0; x < size; x++) {
      const pixel = row * stride + 1 + 4 * x, a = raw[pixel + 3];
      opaque ||= a === 255; clear ||= a === 0;
      if (template) assert.equal(raw[pixel] | raw[pixel + 1] | raw[pixel + 2], 0);
      else teal ||= a === 255 && raw[pixel + 1] > raw[pixel] + 60 && raw[pixel + 2] > raw[pixel] + 50;
    }
  }
  assert.ok(opaque && clear && (template || teal));
}
test('desktop and tray PNGs decode at native sizes; Mac templates are alpha-only', () => {
  for (const [name, size] of [['icon.png', 512], ['icon-mac.png', 1024], ['tray-icon.png', 32], ['trayTemplate.png', 18], ['trayTemplate@2x.png', 36]]) {
    verifyPng(asset(name), size, name.includes('Template'));
  }
});
test('Windows ICO contains seven valid native-resolution PNGs', () => {
  const ico = asset('icon.ico'), sizes = [16, 24, 32, 48, 64, 128, 256];
  assert.equal(ico.readUInt32LE(), 0x00010000); assert.equal(ico.readUInt16LE(4), sizes.length);
  sizes.forEach((size, i) => {
    const entry = 6 + i * 16, offset = ico.readUInt32LE(entry + 12), length = ico.readUInt32LE(entry + 8);
    assert.equal(ico[entry] || 256, size); assert.equal(ico[entry + 1] || 256, size);
    verifyPng(ico.subarray(offset, offset + length), size);
  });
});
test('only a loopback development URL is accepted and it is ignored in packaged builds', () => {
  assert.equal(selectUiURL(true, 'http://example.org').href, backendURL.href);
  assert.equal(selectUiURL(false, 'http://127.0.0.1:5173').port, '5173');
  assert.throws(() => selectUiURL(false, 'https://example.org'));
});

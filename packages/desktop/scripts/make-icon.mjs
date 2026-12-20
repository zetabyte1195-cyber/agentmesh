// Draws the app icon (static/icon.png, 512x512): three agents joined in a mesh on a cyanotype tile, one of
// them marigold. No image tools needed: plain pixels, 4x supersampled, written as a PNG with node:zlib.
// Run: node packages/desktop/scripts/make-icon.mjs
import { Buffer } from 'node:buffer';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const SIZE = 512;
const SS = 4;
const hex = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
const PAPER = hex('#0d1b2a');
const EDGE = hex('#1f3a52');
const GRID = hex('#132638');
const LINE = hex('#8da2b5');
const NODE = hex('#e8eef4');
const GOLD = hex('#f4b942');

const nodes = [
  { x: 0.5, y: 0.27, c: GOLD },
  { x: 0.27, y: 0.7, c: NODE },
  { x: 0.73, y: 0.7, c: NODE },
];
const R_NODE = 0.085;
const W_LINE = 0.028;
const RADIUS = 0.2; // tile corner radius
const MARGIN = 0.04;

function distToSegment(px, py, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const t = Math.max(0, Math.min(1, ((px - a.x) * dx + (py - a.y) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (a.x + t * dx), py - (a.y + t * dy));
}

function insideTile(x, y) {
  const lo = MARGIN;
  const hi = 1 - MARGIN;
  if (x < lo || x > hi || y < lo || y > hi) return false;
  const cx = Math.min(Math.max(x, lo + RADIUS), hi - RADIUS);
  const cy = Math.min(Math.max(y, lo + RADIUS), hi - RADIUS);
  return Math.hypot(x - cx, y - cy) <= RADIUS;
}

/** The colour at one sample point, or null outside the tile. */
function sample(x, y) {
  if (!insideTile(x, y)) return null;
  for (const n of nodes) {
    const d = Math.hypot(x - n.x, y - n.y);
    if (d <= R_NODE) return n.c;
    if (d <= R_NODE + 0.022) return PAPER; // a gap ring around each node
  }
  for (let i = 0; i < nodes.length; i++) {
    if (distToSegment(x, y, nodes[i], nodes[(i + 1) % nodes.length]) <= W_LINE / 2) return LINE;
  }
  const inner = !insideTile((x - 0.5) * 1.03 + 0.5, (y - 0.5) * 1.03 + 0.5);
  if (inner) return EDGE;
  const g = 1 / 16;
  if (Math.abs(x / g - Math.round(x / g)) < 0.04 || Math.abs(y / g - Math.round(y / g)) < 0.04) return GRID;
  return PAPER;
}

const rgba = Buffer.alloc(SIZE * SIZE * 4);
for (let py = 0; py < SIZE; py++) {
  for (let px = 0; px < SIZE; px++) {
    let r = 0;
    let g = 0;
    let b = 0;
    let a = 0;
    for (let sy = 0; sy < SS; sy++) {
      for (let sx = 0; sx < SS; sx++) {
        const c = sample((px + (sx + 0.5) / SS) / SIZE, (py + (sy + 0.5) / SS) / SIZE);
        if (!c) continue;
        r += c[0];
        g += c[1];
        b += c[2];
        a += 1;
      }
    }
    const o = (py * SIZE + px) * 4;
    if (a) {
      rgba[o] = Math.round(r / a);
      rgba[o + 1] = Math.round(g / a);
      rgba[o + 2] = Math.round(b / a);
    }
    rgba[o + 3] = Math.round((a / (SS * SS)) * 255);
  }
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
};

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 6; // RGBA
const raw = Buffer.alloc(SIZE * (SIZE * 4 + 1));
for (let y = 0; y < SIZE; y++) rgba.copy(raw, y * (SIZE * 4 + 1) + 1, y * SIZE * 4, (y + 1) * SIZE * 4);
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);

const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'static', 'icon.png');
writeFileSync(out, png);
console.log(`wrote ${out} (${png.length} bytes)`);

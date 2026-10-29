// Draws the tray icons from the logo's shapes (the orb with its eyes, the three dispatch links and their nodes) and
// writes them to assets/logo/. Node only: shapes are signed distance functions, sampled 16 x 16 per pixel, and the
// PNG and ICO files are encoded here (node:zlib).
//
//   node assets/logo/src/tray.mjs [--preview <dir>]
//
// tray-template.png, tray-template@2x.png   macOS menu-bar template image (black + alpha), 24 x 18 pt
// tray.ico, tray-error.ico                   Windows notification-area icon (16, 20, 24, 32, 40, 48, 64 px), the
//                                            error one with amber links and nodes
// --preview <dir> also writes each Windows size as a PNG there, to look at.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const SUB = 16;

const NAVY = [20, 29, 69];
const BLUE = [31, 107, 255];
const AMBER = [245, 166, 35];
const WHITE = [244, 247, 255];

// Signed distances (negative inside).
const circle = (cx, cy, r) => (x, y) => Math.hypot(x - cx, y - cy) - r;
function segment(ax, ay, bx, by, r) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  return (x, y) => {
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / len2));
    return Math.hypot(x - (ax + t * dx), y - (ay + t * dy)) - r;
  };
}
function roundRect(cx, cy, half, r) {
  return (x, y) => {
    const qx = Math.abs(x - cx) - half + r;
    const qy = Math.abs(y - cy) - half + r;
    return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
  };
}
/** A capsule of width `w` and length `l` centred on (cx, cy), turned `deg` degrees (the logo's eyes). */
function capsule(cx, cy, w, l, deg) {
  const a = (deg * Math.PI) / 180;
  const ux = -Math.sin(a);
  const uy = Math.cos(a);
  const h = (l - w) / 2;
  return segment(cx - ux * h, cy - uy * h, cx + ux * h, cy + uy * h, w / 2);
}

/** The glyph in a 24 x 18 design box: orb on the left, links fanning out to three nodes on the right. */
function glyph({ orbR = 7.1, cx = 7.7, cy = 9, link = 0.8, node = 1.75 } = {}) {
  // Eyes as in the logo (assets/logo/src/gen.py), slightly bolder for small sizes.
  const eyes = [
    [0.13, -0.24],
    [0.59, -0.415],
  ].map(([ex, ey]) => capsule(cx + ex * orbR, cy + ey * orbR, 0.27 * orbR, 0.58 * orbR, -34));
  const nodes = [
    [21.6, 3.4],
    [22.1, 9],
    [21.6, 14.6],
  ];
  // Straight from the orb's rim to each node, like the logo's links leaving the orb.
  const rim = (x, y) => {
    const d = Math.hypot(x - cx, y - cy);
    return [cx + ((x - cx) * (orbR - 0.5)) / d, cy + ((y - cy) * (orbR - 0.5)) / d];
  };
  return {
    orb: circle(cx, cy, orbR),
    ring: circle(cx, cy, orbR + 0.85),
    eyes,
    links: nodes.map(([x, y]) => segment(...rim(x, y), x, y, link)),
    nodes: nodes.map(([x, y]) => roundRect(x, y, node, 0.55)),
  };
}

/**
 * Renders `paint(x, y)` (design units; returns [r, g, b, a] or null) at `w` x `h` pixels, `scale` pixels per unit,
 * shifted by (ox, oy) units. Straight RGBA bytes.
 */
function render(w, h, scale, paint, ox = 0, oy = 0) {
  const px = Buffer.alloc(w * h * 4);
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sj = 0; sj < SUB; sj++) {
        for (let si = 0; si < SUB; si++) {
          const c = paint((i + (si + 0.5) / SUB) / scale - ox, (j + (sj + 0.5) / SUB) / scale - oy);
          if (!c) continue;
          const ca = c[3] ?? 1;
          r += c[0] * ca;
          g += c[1] * ca;
          b += c[2] * ca;
          a += ca;
        }
      }
      const o = (j * w + i) * 4;
      if (a > 0) {
        px[o] = Math.round(r / a);
        px[o + 1] = Math.round(g / a);
        px[o + 2] = Math.round(b / a);
      }
      px[o + 3] = Math.round((a / (SUB * SUB)) * 255);
    }
  }
  return px;
}

const inside = (f, x, y) => f(x, y) <= 0;
const any = (fs, x, y) => fs.some((f) => inside(f, x, y));

/** macOS template: everything black, the eyes cut out. */
function templatePaint(g) {
  return (x, y) => {
    if (inside(g.orb, x, y)) return any(g.eyes, x, y) ? null : [0, 0, 0];
    return any(g.links, x, y) || any(g.nodes, x, y) ? [0, 0, 0] : null;
  };
}

/** Windows: navy orb with a coloured rim (so it shows on a dark taskbar too), white eyes, coloured links and nodes. */
function colourPaint(g, accent) {
  return (x, y) => {
    if (inside(g.orb, x, y)) return any(g.eyes, x, y) ? WHITE : NAVY;
    if (inside(g.ring, x, y) || any(g.links, x, y) || any(g.nodes, x, y)) return accent;
    return null;
  };
}

const CRC = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
function crc32(buf) {
  let c = -1;
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "latin1");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}
function png(w, h, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

/** A 32-bit BMP icon entry (BITMAPINFOHEADER, bottom-up BGRA, AND mask set where fully transparent). */
function icoEntry(s, rgba) {
  const maskRow = Math.ceil(s / 32) * 4;
  const out = Buffer.alloc(40 + s * s * 4 + maskRow * s);
  out.writeInt32LE(40, 0);
  out.writeInt32LE(s, 4);
  out.writeInt32LE(s * 2, 8);
  out.writeInt16LE(1, 12);
  out.writeInt16LE(32, 14);
  out.writeInt32LE(s * s * 4 + maskRow * s, 20);
  let o = 40;
  for (let y = s - 1; y >= 0; y--) {
    for (let x = 0; x < s; x++) {
      const p = (y * s + x) * 4;
      out.set([rgba[p + 2], rgba[p + 1], rgba[p], rgba[p + 3]], o);
      o += 4;
    }
  }
  for (let y = s - 1; y >= 0; y--) {
    for (let x = 0; x < s; x++) if (rgba[(y * s + x) * 4 + 3] === 0) out[o + (x >> 3)] |= 0x80 >> (x & 7);
    o += maskRow;
  }
  return out;
}
function ico(images) {
  const head = Buffer.alloc(6 + 16 * images.length);
  head.writeInt16LE(0, 0);
  head.writeInt16LE(1, 2);
  head.writeInt16LE(images.length, 4);
  let offset = head.length;
  images.forEach(({ s, data }, i) => {
    const e = 6 + 16 * i;
    head[e] = s % 256;
    head[e + 1] = s % 256;
    head.writeInt16LE(1, e + 4);
    head.writeInt16LE(32, e + 6);
    head.writeInt32LE(data.length, e + 8);
    head.writeInt32LE(offset, e + 12);
    offset += data.length;
  });
  return Buffer.concat([head, ...images.map((i) => i.data)]);
}

const WIN_SIZES = [16, 20, 24, 32, 40, 48, 64];
const previewAt = process.argv.indexOf("--preview");
const preview = previewAt > 0 ? process.argv[previewAt + 1] : null;
if (preview) mkdirSync(preview, { recursive: true });

// macOS: 24 x 18 pt, at 1x and 2x.
const mac = glyph();
for (const [scale, name] of [
  [1, "tray-template.png"],
  [2, "tray-template@2x.png"],
]) {
  writeFileSync(path.join(OUT, name), png(24 * scale, 18 * scale, render(24 * scale, 18 * scale, scale, templatePaint(mac))));
}

// Windows: the 24 x 18 glyph centred in a square, with room for the orb's rim.
const win = glyph({ orbR: 6.9, cx: 7.9 });
for (const [accent, name] of [
  [BLUE, "tray.ico"],
  [AMBER, "tray-error.ico"],
]) {
  const images = WIN_SIZES.map((s) => {
    const scale = s / 24.4;
    const rgba = render(s, s, scale, colourPaint(win, accent), 0.2, (24.4 - 18) / 2);
    if (preview) writeFileSync(path.join(preview, `${name.replace(".ico", "")}-${s}.png`), png(s, s, rgba));
    return { s, data: icoEntry(s, rgba) };
  });
  writeFileSync(path.join(OUT, name), ico(images));
}

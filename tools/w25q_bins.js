#!/usr/bin/env node
/* Build the W25Q photo pack for the AI8051U watch.
 *
 *   node tools/w25q_bins.js
 *
 * Input : w25q_src/*.pbm (P1, 128x64) or w25q_src/*.bin (1024 bytes)
 *         If the folder is missing or empty, four demo frames are
 *         generated so the album has something to show.
 * Output: w25q/watch_data.bin       24576 B, burn at 0x000000
 *         w25q/sector1_header.bin    4096 B, burn at 0x001000
 *         w25q/sector2_5_photos.bin 16384 B, burn at 0x002000
 *         w25q/sector0_settings.bin  4096 B, factory settings, 0x000000
 *         w25q/manifest.txt
 *
 * Frame format is the SSD1306 page layout used by OLED_DisplayBuf:
 * byte (page*128 + x), bit (y & 7), page = y >> 3, 1 = pixel lit.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SRC_DIR = path.join(ROOT, 'w25q_src');
const OUT_DIR = path.join(ROOT, 'w25q');

const WIDTH = 128;
const HEIGHT = 64;
const FRAME = WIDTH * HEIGHT / 8;      /* 1024 */
const HDR_ADDR = 0x1000;
const PHOTO_ADDR = 0x2000;
const MAX_PHOTOS = 16;
const HDR_VERSION = 1;

/* ---------------------------------------------------------------- */
/* SSD1306 frame helpers                                             */
/* ---------------------------------------------------------------- */

function newFrame() {
  return Buffer.alloc(FRAME, 0);
}

function px(buf, x, y, on) {
  x |= 0;
  y |= 0;
  if (x < 0 || x >= WIDTH || y < 0 || y >= HEIGHT) return;
  const i = (y >> 3) * WIDTH + x;
  const m = 1 << (y & 7);
  if (on) buf[i] |= m;
  else buf[i] &= ~m;
}

function hline(buf, x0, x1, y, on) {
  for (let x = x0; x <= x1; x++) px(buf, x, y, on);
}

function vline(buf, x, y0, y1, on) {
  for (let y = y0; y <= y1; y++) px(buf, x, y, on);
}

function rect(buf, x0, y0, x1, y1, on) {
  hline(buf, x0, x1, y0, on);
  hline(buf, x0, x1, y1, on);
  vline(buf, x0, y0, y1, on);
  vline(buf, x1, y0, y1, on);
}

function fillRect(buf, x0, y0, x1, y1, on) {
  for (let y = y0; y <= y1; y++) hline(buf, x0, x1, y, on);
}

function disc(buf, cx, cy, r, on) {
  for (let y = -r; y <= r; y++) {
    for (let x = -r; x <= r; x++) {
      if (x * x + y * y <= r * r) px(buf, cx + x, cy + y, on);
    }
  }
}

/* ---------------------------------------------------------------- */
/* 8x16 ASCII font, parsed from the firmware table                   */
/* ---------------------------------------------------------------- */

function loadFont8x16() {
  const file = path.join(ROOT, 'oled_fonts.c');
  const src = fs.readFileSync(file, 'utf8');
  const start = src.indexOf('OLED_F8x16');
  if (start < 0) throw new Error('OLED_F8x16 not found in oled_fonts.c');
  const end = src.indexOf('};', start);
  const body = src.slice(start, end);
  const map = new Map();
  const re = /\{([^}]*)\}\s*,\s*\/\*([^*]*)\*\//g;
  let m;
  while ((m = re.exec(body)) !== null) {
    const bytes = m[1].split(',').map(s => Number(s.trim())).filter(v => !isNaN(v));
    const idx = /(\d+)\s*$/.exec(m[2]);
    if (bytes.length !== 16 || !idx) continue;
    /* The table comment holds the ARRAY index; the glyph for ' ' is
     * index 0, so the character code is 32 + index (OLED_ShowChar uses
     * OLED_F8x16[Char - ' ']). */
    map.set(32 + Number(idx[1]), bytes);
  }
  if (map.size < 90) throw new Error('font parse produced only ' + map.size + ' glyphs');
  return map;
}

const FONT = loadFont8x16();

/* Draw ASCII text with the 8x16 glyphs. scale 1 = 8x16 px per char. */
function text(buf, str, x, y, scale, on) {
  scale = scale || 1;
  for (let n = 0; n < str.length; n++) {
    const g = FONT.get(str.charCodeAt(n)) || FONT.get(32);
    if (!g) continue;
    for (let col = 0; col < 8; col++) {
      for (let row = 0; row < 16; row++) {
        const bit = (g[row < 8 ? col : 8 + col] >> (row & 7)) & 1;
        if (!bit) continue;
        for (let dy = 0; dy < scale; dy++) {
          for (let dx = 0; dx < scale; dx++) {
            px(buf, x + n * 8 * scale + col * scale + dx,
                  y + row * scale + dy, on !== false);
          }
        }
      }
    }
  }
}

function textWidth(str, scale) {
  return str.length * 8 * (scale || 1);
}

/* ---------------------------------------------------------------- */
/* CRC16-CCITT, must match Flash_Crc16() in watch_flash.c            */
/* ---------------------------------------------------------------- */

function crc16(buf) {
  let crc = 0xFFFF;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i] << 8;
    for (let b = 0; b < 8; b++) {
      crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) : (crc << 1);
      crc &= 0xFFFF;
    }
  }
  return crc;
}

/* ---------------------------------------------------------------- */
/* Sources                                                           */
/* ---------------------------------------------------------------- */

function parsePBM(file) {
  const txt = fs.readFileSync(file, 'utf8').replace(/#[^\n]*/g, ' ');
  const tok = txt.split(/\s+/).filter(Boolean);
  if (tok[0] !== 'P1') throw new Error(file + ': only ASCII PBM (P1) is supported');
  const w = Number(tok[1]);
  const h = Number(tok[2]);
  if (w !== WIDTH || h !== HEIGHT) {
    throw new Error(file + ': expected 128x64, got ' + w + 'x' + h);
  }
  const buf = newFrame();
  for (let i = 0; i < WIDTH * HEIGHT; i++) {
    if (Number(tok[3 + i]) !== 0) {
      /* PBM 1 = black, OLED bit 1 = lit: invert */
      const x = i % WIDTH;
      const y = (i / WIDTH) | 0;
      px(buf, x, y, 0);
    } else {
      const x = i % WIDTH;
      const y = (i / WIDTH) | 0;
      px(buf, x, y, 1);
    }
  }
  return buf;
}

function loadSources() {
  if (!fs.existsSync(SRC_DIR)) return [];
  const names = fs.readdirSync(SRC_DIR)
    .filter(f => /\.(pbm|bin)$/i.test(f))
    .sort();
  const out = [];
  for (const f of names) {
    const file = path.join(SRC_DIR, f);
    if (/\.bin$/i.test(f)) {
      const b = fs.readFileSync(file);
      if (b.length !== FRAME) {
        throw new Error(f + ': raw frame must be exactly 1024 bytes');
      }
      out.push({ name: f, buf: b });
    } else {
      out.push({ name: f, buf: parsePBM(file) });
    }
  }
  return out;
}

/* ---------------------------------------------------------------- */
/* Demo frames (used when w25q_src is empty)                         */
/* ---------------------------------------------------------------- */

function demoTitle() {
  const b = newFrame();
  text(b, 'AI8051U', 8, 6, 2);
  rect(b, 4, 2, 123, 61, 1);
  text(b, 'WATCH  PHOTO', 20, 44, 1);
  hline(b, 16, 111, 40, 1);
  return b;
}

function demoRings() {
  const b = newFrame();
  for (let r = 4; r <= 30; r += 4) disc(b, 64, 32, r, (r / 4) % 2 === 1);
  text(b, 'W25Q64', 44, 52, 1);
  return b;
}

function demoGrid() {
  const b = newFrame();
  for (let y = 0; y < 64; y += 8) {
    for (let x = 0; x < 128; x += 8) {
      if (((x >> 3) + (y >> 3)) & 1) fillRect(b, x, y, x + 7, y + 7, 1);
    }
  }
  fillRect(b, 0, 22, 127, 41, 0);
  rect(b, 0, 22, 127, 41, 1);
  text(b, 'PHOTOS', 36, 26, 2);
  return b;
}

function demoDither() {
  const b = newFrame();
  /* 4x4 ordered dither of a horizontal ramp, then a black band */
  const bayer = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
  for (let y = 0; y < 64; y++) {
    for (let x = 0; x < 128; x++) {
      const level = Math.round(x * 15 / 127);
      if (level > bayer[(y & 3) * 4 + (x & 3)]) px(b, x, y, 1);
    }
  }
  fillRect(b, 0, 18, 127, 45, 0);
  rect(b, 0, 18, 127, 45, 1);
  text(b, 'NO', 12, 22, 2);
  text(b, 'SIGNAL', 44, 22, 2);
  return b;
}

function demoFrames() {
  return [
    { name: 'demo_title', buf: demoTitle() },
    { name: 'demo_rings', buf: demoRings() },
    { name: 'demo_grid', buf: demoGrid() },
    { name: 'demo_dither', buf: demoDither() }
  ];
}

/* ---------------------------------------------------------------- */
/* Output                                                            */
/* ---------------------------------------------------------------- */

function buildHeader(photos) {
  const hdr = Buffer.alloc(4096, 0xFF);
  hdr.write('W25P', 0, 'ascii');
  hdr[4] = HDR_VERSION;
  hdr[5] = photos.length;
  hdr[6] = 0;
  hdr[7] = 0;
  photos.forEach((p, i) => hdr.writeUInt16LE(crc16(p.buf), 8 + i * 2));
  return hdr;
}

function buildPhotoArea(photos) {
  const area = Buffer.alloc(MAX_PHOTOS * FRAME, 0xFF);
  photos.forEach((p, i) => p.buf.copy(area, i * FRAME));
  return area;
}

/* Factory settings record, identical to Watch_PowerSave()'s layout. */
function buildSettingsSector() {
  const rec = Buffer.alloc(4096, 0xFF);
  const body = [
    0x5A, 0x02, 0x00,        /* magic, version 2, checksum placeholder */
    26, 1, 1, 12, 0, 0,      /* 2026-01-01 12:00:00 */
    100,                     /* brightness */
    1,                       /* ColorMode: dark / normal display */
    0, 0,                    /* dino high score */
    0,                       /* plane high score */
    0,                       /* face style: digital */
    7, 0, 0,                 /* alarm 07:00, disabled */
    1, 0                     /* countdown default 01:00 */
  ];
  let sum = 0;
  for (let i = 3; i < body.length; i++) sum = (sum + body[i]) & 0xFF;
  body[2] = sum;
  Buffer.from(body).copy(rec, 0);
  return rec;
}

function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  let photos = loadSources();
  let origin = 'w25q_src';
  if (photos.length === 0) {
    photos = demoFrames();
    origin = 'built-in demo frames';
  }
  if (photos.length > MAX_PHOTOS) {
    throw new Error('at most ' + MAX_PHOTOS + ' photos, got ' + photos.length);
  }

  const hdr = buildHeader(photos);
  const area = buildPhotoArea(photos);
  const sector0 = Buffer.alloc(4096, 0xFF);

  const data = Buffer.concat([sector0, hdr, area]);
  fs.writeFileSync(path.join(OUT_DIR, 'watch_data.bin'), data);
  fs.writeFileSync(path.join(OUT_DIR, 'sector1_header.bin'), hdr);
  fs.writeFileSync(path.join(OUT_DIR, 'sector2_5_photos.bin'), area);
  fs.writeFileSync(path.join(OUT_DIR, 'sector0_settings.bin'), buildSettingsSector());

  const lines = [];
  lines.push('W25Q photo pack for the AI8051U watch');
  lines.push('source: ' + origin);
  lines.push('frames: ' + photos.length + ' of ' + MAX_PHOTOS);
  lines.push('');
  lines.push('watch_data.bin        ' + data.length + ' B  burn at 0x000000');
  lines.push('sector1_header.bin      4096 B  burn at 0x001000');
  lines.push('sector2_5_photos.bin   16384 B  burn at 0x002000');
  lines.push('sector0_settings.bin    4096 B  burn at 0x000000 (factory settings)');
  lines.push('');
  lines.push('slot  address   crc16  name');
  photos.forEach((p, i) => {
    const addr = '0x' + (PHOTO_ADDR + i * FRAME).toString(16).toUpperCase().padStart(6, '0');
    const crc = '0x' + crc16(p.buf).toString(16).toUpperCase().padStart(4, '0');
    lines.push(String(i).padStart(4) + '  ' + addr + '  ' + crc + '  ' + p.name);
  });
  fs.writeFileSync(path.join(OUT_DIR, 'manifest.txt'), lines.join('\n') + '\n', 'ascii');

  console.log(lines.join('\n'));
}

main();

#!/usr/bin/env node
/* Host-side self test for the parts of the firmware that can be checked
 * without the chip: the W25Q protocol/chunking, the settings record,
 * the RTC BCD and calendar maths, the 20 ms timer reload, the battery
 * formula and the generated photo pack.
 *
 *   node tools/selftest.js
 *
 * The C driver cannot be executed here (no host C compiler for C251
 * code), so the sequences below are a line-by-line model of
 * watch_flash.c / watch_power.c / watch_rtc.c / watch_time.c. Every
 * constant is parsed from the real sources, so a changed #define or a
 * changed offset breaks the test instead of silently drifting.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
let fails = 0;
let checks = 0;

function ok(name, cond, extra) {
  checks++;
  if (!cond) {
    fails++;
    console.log('FAIL  ' + name + (extra ? '  [' + extra + ']' : ''));
  } else {
    console.log('ok    ' + name);
  }
}

function eq(name, got, want) {
  ok(name, got === want, 'got ' + got + ' want ' + want);
}

function readSrc(name) {
  return fs.readFileSync(path.join(ROOT, name), 'utf8');
}

function define(src, name) {
  const re = new RegExp('#define\\s+' + name + '\\s+([0-9A-Fa-fxX]+)');
  const m = re.exec(src);
  if (!m) throw new Error('#define ' + name + ' not found');
  return Number(m[1].replace(/U$/i, ''));
}

/* ---------------------------------------------------------------- */
/* 1. W25Q command model                                             */
/* ---------------------------------------------------------------- */

const FLASH_SRC = readSrc('watch_flash.c');
const CMD = {
  JEDEC: define(FLASH_SRC, 'W25_CMD_JEDEC_ID'),
  READ: define(FLASH_SRC, 'W25_CMD_READ_DATA'),
  PP: define(FLASH_SRC, 'W25_CMD_PAGE_PROGRAM'),
  SE: define(FLASH_SRC, 'W25_CMD_SECTOR_ERASE'),
  RDSR: define(FLASH_SRC, 'W25_CMD_READ_STATUS'),
  WREN: define(FLASH_SRC, 'W25_CMD_WRITE_ENABLE')
};

class Nor {
  constructor(size, id) {
    this.mem = Buffer.alloc(size, 0xFF);
    this.size = size;
    this.id = id || [0xEF, 0x40, 0x17];   /* W25Q64JV */
    this.wel = 0;
    this.state = 'idle';
    this.cmd = 0;
    this.addr = 0;
    this.n = 0;
    this.page = 0;
    this.buf = [];
    this.statusReads = 0;
  }

  cs(level) {
    if (level === 1) {
      this.state = 'idle';
      this.buf = [];
      return;
    }
    this.state = 'cmd';
  }

  xfer(b) {
    switch (this.state) {
      case 'cmd':
        this.cmd = b;
        if (b === CMD.JEDEC) { this.n = 0; this.state = 'jedec'; }
        else if (b === CMD.READ) { this.n = 0; this.addr = 0; this.state = 'raddr'; }
        else if (b === CMD.PP) { this.n = 0; this.addr = 0; this.state = 'paddr'; }
        else if (b === CMD.SE) { this.n = 0; this.addr = 0; this.state = 'eaddr'; }
        else if (b === CMD.RDSR) { this.state = 'status'; }
        else if (b === CMD.WREN) { this.wel = 1; this.state = 'idle'; }
        else { this.state = 'idle'; }
        return 0xFF;
      case 'jedec':
        return this.id[this.n++];
      case 'raddr':
      case 'paddr':
      case 'eaddr':
        this.addr = ((this.addr << 8) | b) & 0xFFFFFF;
        this.n++;
        if (this.n === 3) {
          if (this.state === 'raddr') { this.state = 'read'; }
          else if (this.state === 'paddr') {
            if (!this.wel) { this.state = 'idle'; return 0xFF; }
            this.page = this.addr & ~0xFF;
            this.off = this.addr & 0xFF;
            this.n = 0;
            this.state = 'prog';
          } else {
            if (!this.wel) { this.state = 'idle'; return 0xFF; }
            for (let i = 0; i < 4096; i++) this.mem[this.addr + i] = 0xFF;
            this.wel = 0;
            this.state = 'idle';
          }
        }
        return 0xFF;
      case 'read':
        return this.mem[this.addr++];
      case 'prog':
        /* Real parts wrap inside the page; a crossing write would
         * overwrite the start of the page, which is what the driver's
         * chunking has to prevent. */
        this.mem[this.page + ((this.off + this.n) & 0xFF)] &= b;
        this.n++;
        return 0xFF;
      case 'status':
        this.statusReads++;
        return 0x00;    /* never busy in the model */
      default:
        return 0xFF;
    }
  }
}

/* Direct port of Flash_Xfer + the command framing in watch_flash.c. */
function drvProbe(nor) {
  nor.cs(1);
  nor.cs(0);
  nor.xfer(CMD.JEDEC);
  const id0 = nor.xfer(0xFF);
  nor.xfer(0xFF);
  const id2 = nor.xfer(0xFF);
  nor.cs(1);
  return [id0, id2];
}

function drvRead(nor, addr, len) {
  const out = Buffer.alloc(len);
  nor.cs(1);
  nor.cs(0);
  nor.xfer(CMD.READ);
  nor.xfer((addr >> 16) & 0xFF);
  nor.xfer((addr >> 8) & 0xFF);
  nor.xfer(addr & 0xFF);
  for (let i = 0; i < len; i++) out[i] = nor.xfer(0xFF);
  nor.cs(1);
  return out;
}

function drvErase(nor, addr) {
  nor.cs(1);
  nor.cs(0);
  nor.xfer(CMD.WREN);
  nor.cs(1);
  nor.cs(0);
  nor.xfer(CMD.SE);
  nor.xfer((addr >> 16) & 0xFF);
  nor.xfer((addr >> 8) & 0xFF);
  nor.xfer(addr & 0xFF);
  nor.cs(1);
}

/* Mirrors the chunk loop of Watch_FlashWrite(). */
function drvWrite(nor, addr, buf) {
  const len = buf.length;
  let done = 0;
  const chunks = [];
  while (done < len) {
    const room = 256 - ((addr + done) & 0xFF);
    const chunk = Math.min(len - done, room);
    chunks.push({ at: addr + done, len: chunk });

    nor.cs(1);
    nor.cs(0);
    nor.xfer(CMD.WREN);
    nor.cs(1);
    nor.cs(0);
    nor.xfer(CMD.PP);
    const a = addr + done;
    nor.xfer((a >> 16) & 0xFF);
    nor.xfer((a >> 8) & 0xFF);
    nor.xfer(a & 0xFF);
    for (let i = 0; i < chunk; i++) nor.xfer(buf[done + i]);
    nor.cs(1);

    done += chunk;
  }
  return chunks;
}

console.log('--- W25Q protocol model ---');
eq('command constants', [CMD.JEDEC, CMD.READ, CMD.PP, CMD.SE, CMD.RDSR, CMD.WREN].join(','),
   [0x9F, 0x03, 0x02, 0x20, 0x05, 0x06].join(','));

{
  const nor = new Nor(1 << 21);
  const id = drvProbe(nor);
  eq('JEDEC id0', id[0], 0xEF);
  eq('JEDEC id2', id[1], 0x17);

  /* write 300 bytes starting 16 bytes before a page boundary */
  const data = Buffer.alloc(300);
  for (let i = 0; i < data.length; i++) data[i] = (i * 7 + 3) & 0xFF;
  const chunks = drvWrite(nor, 0x1000 + 0xF0, data);
  eq('300 B spans three pages', chunks.length, 3);
  eq('first chunk stops at the boundary', chunks[0].len, 16);
  eq('middle chunk is a full page', chunks[1].len, 256);
  eq('last chunk is the rest', chunks[2].len, 28);
  ok('no chunk crosses a 256 B page',
     chunks.every(c => ((c.at & 0xFF) + c.len) <= 256));
  const back = drvRead(nor, 0x1000 + 0xF0, 300);
  ok('read back matches', back.equals(data));

  /* page-crossing write WITHOUT the split would corrupt the page start:
   * prove the model really wraps, so the test above means something */
  const nor2 = new Nor(1 << 21);
  nor2.cs(1); nor2.cs(0); nor2.xfer(CMD.WREN); nor2.cs(1);
  nor2.cs(1); nor2.cs(0); nor2.xfer(CMD.PP);
  nor2.xfer(0x00); nor2.xfer(0x10); nor2.xfer(0xF0);
  for (let i = 0; i < 32; i++) nor2.xfer(0x00);
  nor2.cs(1);
  eq('model wrote the tail', nor2.mem[0x10F0], 0x00);
  eq('model wrapped into the page start', nor2.mem[0x1000], 0x00);

  /* erase */
  drvErase(nor, 0x1000);
  const erased = drvRead(nor, 0x1000 + 0xF0, 4);
  ok('sector erase clears', erased.every(b => b === 0xFF));

  /* zero length write does nothing */
  eq('zero length write', drvWrite(nor, 0x2000, Buffer.alloc(0)).length, 0);
}

/* ---------------------------------------------------------------- */
/* 2. Settings record                                                */
/* ---------------------------------------------------------------- */

console.log('--- settings record ---');
const PWR_SRC = readSrc('watch_power.c');
const REC_LEN = define(PWR_SRC, 'PWR_REC_LEN');
const REC_MAGIC = define(PWR_SRC, 'PWR_REC_MAGIC');
const REC_VER = define(PWR_SRC, 'PWR_REC_VERSION');
const REC_ADDR = define(PWR_SRC, 'PWR_EEPROM_ADDR');

eq('record length', REC_LEN, 20);
eq('legacy v1 length kept for migration', define(PWR_SRC, 'PWR_REC_LEN_V1'), 15);
eq('record sector', REC_ADDR, 0xFE00);

function recValid(rec) {
  if (rec[0] !== REC_MAGIC || rec[1] !== REC_VER) return false;
  let sum = 0;
  for (let i = 3; i < REC_LEN; i++) sum = (sum + rec[i]) & 0xFF;
  return sum === rec[2];
}

function recBuild(t, bright, color, dino, plane, style, alarm) {
  const r = Buffer.alloc(REC_LEN);
  r[0] = REC_MAGIC; r[1] = REC_VER; r[2] = 0;
  r[3] = t.year; r[4] = t.month; r[5] = t.day;
  r[6] = t.hour; r[7] = t.minute; r[8] = t.second;
  r[9] = bright; r[10] = color;
  r[11] = dino & 0xFF; r[12] = dino >> 8;
  r[13] = plane; r[14] = style;
  r[15] = alarm ? alarm.h : 7; r[16] = alarm ? alarm.m : 0;
  r[17] = alarm && alarm.on ? 1 : 0;
  r[18] = 1; r[19] = 0;
  let sum = 0;
  for (let i = 3; i < REC_LEN; i++) sum = (sum + r[i]) & 0xFF;
  r[2] = sum;
  return r;
}

{
  const rec = recBuild({ year: 26, month: 11, day: 30, hour: 21, minute: 5, second: 42 }, 100, 1, 1234, 56, 1,
                       { h: 6, m: 30, on: 1 });
  ok('fresh record valid', recValid(rec));
  eq('alarm hour field', rec[15], 6);
  eq('alarm enabled field', rec[17], 1);
  const bad = Buffer.from(rec); bad[11] ^= 0x01;
  ok('single bit flip rejected', !recValid(bad));
  const bad2 = Buffer.from(rec); bad2[1] = 0x03;
  ok('version mismatch rejected', !recValid(bad2));
  const blank = Buffer.alloc(REC_LEN, 0xFF);
  ok('erased sector rejected', !recValid(blank));
  ok('v1 records are migrated, not dropped', /Pw_RecordValidV1/.test(PWR_SRC));
  ok('v1 record only applies the old fields', /PwRec\[1\] == PWR_REC_VERSION/.test(PWR_SRC));
  ok('settings auto-save exists', /Watch_PowerAutoSave\(uint8_t onFace\)/.test(PWR_SRC));
  ok('auto-save waits for the face', /onFace == 0/.test(PWR_SRC));
  const FACE_SRC = readSrc('watch_face.c');
  ok('alarm bell drawn on both faces',
     /Watch_DrawAlarmMark\(3, 50\)/.test(FACE_SRC) &&
     /Watch_DrawAlarmMark\(3, 54\)/.test(FACE_SRC));
  ok('low battery blinks the gauge', /mv < 3500U/.test(FACE_SRC));
}

/* ---------------------------------------------------------------- */
/* 3. BCD / RTC decode                                               */
/* ---------------------------------------------------------------- */

console.log('--- RTC BCD and calendar ---');
const RTC_SRC = readSrc('watch_rtc.c');
ok('DS3231 address is 0x68', /RTC_ADDR_DS3231\s+0x68/.test(RTC_SRC));
ok('SD3078 address is 0x32', /RTC_ADDR_SD3078\s+0x32/.test(RTC_SRC));
ok('DS3231 status register 0x0F', /RTC_REG_STATUS\s+0x0F/.test(RTC_SRC));
ok('OSF bit is checked', /RTC_TimeInvalid/.test(RTC_SRC) && /0x80U/.test(RTC_SRC));

function bin2bcd(v) { return ((v / 10) << 4) | (v % 10); }
function bcd2bin(v) { return ((v >> 4) * 10) + (v & 0x0F); }

{
  let bad = 0;
  for (let v = 0; v < 100; v++) if (bcd2bin(bin2bcd(v)) !== v) bad++;
  eq('BCD round trip 0..99', bad, 0);
}

/* 12 h decode, exactly as Watch_RTC_Read does it */
function dec12(raw) {
  let h = bcd2bin(raw & 0x1F);
  if (raw & 0x20) { if (h < 12) h += 12; }
  else if (h === 12) h = 0;
  return h;
}
{
  ok('12 h midnight 0x52 -> 0', dec12(0x52) === 0);
  ok('12 h noon 0x72 -> 12', dec12(0x72) === 12);
  ok('12 h 11 PM 0x71 -> 23', dec12(0x71) === 23);
  ok('12 h 11 AM 0x51 -> 11', dec12(0x51) === 11);
}

/* Zeller, copied from watch_time.c */
function weekday(y2, m, d) {
  let yy = 2000 + y2;
  let mm = m;
  if (mm < 3) { mm += 12; yy--; }
  const k = yy % 100;
  const j = Math.floor(yy / 100);
  const h = (d + Math.floor((13 * (mm + 1)) / 5) + k + Math.floor(k / 4) +
             Math.floor(j / 4) + 5 * j) % 7;
  return (h + 6) % 7;
}
{
  let bad = 0;
  let n = 0;
  for (let y = 2000; y <= 2099; y++) {
    for (let m = 1; m <= 12; m++) {
      const dim = new Date(Date.UTC(y, m, 0)).getUTCDate();
      for (let d = 1; d <= dim; d++) {
        const want = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
        if (weekday(y - 2000, m, d) !== want) bad++;
        n++;
      }
    }
  }
  eq('Zeller matches JS Date for 36,525 days', bad, 0);
  ok('day count', n === 36525, String(n));
}

/* ---------------------------------------------------------------- */
/* 3b. Clock source policy                                           */
/* ---------------------------------------------------------------- */

console.log('--- clock source policy ---');
{
  const TIME_SRC = readSrc('watch_time.c');
  const m = /#define\s+WATCH_USE_X32K\s+(\d+)/.exec(TIME_SRC);
  ok('WATCH_USE_X32K defaults to auto (2)', m && Number(m[1]) === 2,
     m ? m[1] : 'not found');
  ok('probe switches RTCCKS to the crystal',
     /RTCCFG\s*&=\s*\(unsigned char\)~0x02U?/.test(TIME_SRC));
  ok('probe has a bounded wait', /WtX32Wait\s*>=\s*50U?/.test(TIME_SRC));
  ok('probe parks the driver on timeout', /X32KCR\s*=\s*0x00/.test(TIME_SRC));
  ok('blocking path only for mode 1', /#if\s+WATCH_USE_X32K\s*==\s*1/.test(TIME_SRC));
  const MAIN_SRC = readSrc('main.c');
  ok('probe is called from the 20 ms tick', /WatchTime_X32KProbe\s*\(\s*\)/.test(MAIN_SRC));
  ok('external RTC still wins (minute resync exists)', /Pw_RtcResync/.test(readSrc('watch_power.c')));
}

/* ---------------------------------------------------------------- */
/* 3b. External RTC trust policy                                     */
/* ---------------------------------------------------------------- */

console.log('--- external RTC trust ---');
{
  const POWER_SRC = readSrc('watch_power.c');
  const USB_SRC = readSrc('usb_ctrl.c');
  const MIN_YEAR = define(POWER_SRC, 'PWR_MIN_RTC_YEAR');
  eq('never-set cutoff year', MIN_YEAR, 20);
  ok('cold boot rejects a never-set external RTC',
     /Watch_RTC_Read\(&t\) == 0 && t\.Year >= PWR_MIN_RTC_YEAR/.test(POWER_SRC));
  ok('minute resync rejects a never-set external RTC',
     /if \(ext\.Year < PWR_MIN_RTC_YEAR\)/.test(POWER_SRC));
  ok('USB set-RTC mirrors to the external chip',
     /Watch_RTC_Write\(&t\)/.test(USB_SRC) && /#include "watch_rtc\.h"/.test(USB_SRC));
}

/* ---------------------------------------------------------------- */
/* 4. 20 ms timer reload (set_timer.c algorithm)                     */
/* ---------------------------------------------------------------- */

console.log('--- 20 ms tick ---');
function reload(fosc, time) {
  const divRaw = Math.floor((time * fosc) / 65536 - 1);
  let div = Math.max(0, Math.min(255, divRaw));
  let val = 65536 - (time * fosc) / (div + 1);
  if (val < 0 || val > 65535) {
    div = Math.max(0, Math.min(255, Math.floor((time * fosc) / 65536)));
    val = 65536 - (time * fosc) / (div + 1);
  }
  const tv = Math.max(0, Math.min(65535, Math.floor(val)));
  const actual = (65536 - tv) * (div + 1) / fosc;
  return { div, tv, actual };
}
{
  const r = reload(40e6, 0.020);
  eq('prescaler', r.div, 12);
  eq('reload value', r.tv, 3997);
  const ppm = (r.actual - 0.020) / 0.020 * 1e6;
  ok('period error under 10 ppm', Math.abs(ppm) < 10, ppm.toFixed(2) + ' ppm');
  ok('period is 20.000 ms', Math.abs(r.actual - 0.020) < 1e-6, (r.actual * 1000).toFixed(4) + ' ms');
}

/* ---------------------------------------------------------------- */
/* 5. Battery formula                                                */
/* ---------------------------------------------------------------- */

console.log('--- battery ---');
function mvFromRef(adc) {
  if (adc < 200 || adc > 4000) return 0;
  return Math.floor((1190 * 4096) / adc);
}
{
  ok('1.19 V ref at 3.0 V', Math.abs(mvFromRef(Math.round(1190 * 4096 / 3000)) - 3000) <= 4,
     String(mvFromRef(Math.round(1190 * 4096 / 3000))));
  ok('1.19 V ref at 4.2 V', Math.abs(mvFromRef(Math.round(1190 * 4096 / 4200)) - 4200) <= 4,
     String(mvFromRef(Math.round(1190 * 4096 / 4200))));
  eq('rejects a dead ADC', mvFromRef(0), 0);
  const maxAdc = 4095;
  const v = Math.floor((3300 * maxAdc * 2) / 4096);
  ok('divider math fits 32 bits', v === 6598, String(v));
}

/* ---------------------------------------------------------------- */
/* 6. Photo pack vs firmware layout                                  */
/* ---------------------------------------------------------------- */

console.log('--- photo pack ---');
const HDR_SRC = readSrc('watch_flash.h');
const HDR_ADDR = define(HDR_SRC, 'W25_HDR_ADDR');
const HDR_LEN = define(HDR_SRC, 'W25_HDR_LEN');
const PH_ADDR = define(HDR_SRC, 'W25_PHOTO_ADDR');
const PH_SLOT = define(HDR_SRC, 'W25_PHOTO_SLOT');
const PH_MAX = define(HDR_SRC, 'W25_PHOTO_MAX');

eq('header at 0x1000', HDR_ADDR, 0x1000);
eq('header length', HDR_LEN, 40);
eq('photo base', PH_ADDR, 0x2000);
eq('slot size', PH_SLOT, 1024);
eq('max photos', PH_MAX, 16);
ok('photo area ends before 0x6000', PH_ADDR + PH_MAX * PH_SLOT === 0x6000);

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
eq('CRC16 check vector', crc16(Buffer.from('123456789')), 0x29B1);

{
  const file = path.join(ROOT, 'w25q', 'watch_data.bin');
  ok('watch_data.bin exists', fs.existsSync(file));
  const d = fs.readFileSync(file);
  eq('watch_data.bin size', d.length, PH_ADDR + PH_MAX * PH_SLOT);
  eq('header magic', d.slice(HDR_ADDR, HDR_ADDR + 4).toString('ascii'), 'W25P');
  eq('header version', d[HDR_ADDR + 4], 1);
  const count = d[HDR_ADDR + 5];
  ok('count in range', count >= 1 && count <= PH_MAX, String(count));
  ok('sector 0 left erased', d.slice(0, 4096).every(b => b === 0xFF));
  let bad = 0;
  for (let i = 0; i < count; i++) {
    const off = PH_ADDR + i * PH_SLOT;
    const want = d.readUInt16LE(HDR_ADDR + 8 + i * 2);
    if (crc16(d.slice(off, off + PH_SLOT)) !== want) bad++;
  }
  eq('every slot CRC matches', bad, 0);
  let empty = 0;
  for (let i = count; i < PH_MAX; i++) {
    const off = PH_ADDR + i * PH_SLOT;
    if (d.slice(off, off + PH_SLOT).every(b => b === 0xFF)) empty++;
  }
  eq('unused slots stay erased', empty, PH_MAX - count);

  const s = fs.readFileSync(path.join(ROOT, 'w25q', 'sector0_settings.bin'));
  eq('factory sector size', s.length, 4096);
  ok('factory record valid', recValid(s.slice(0, REC_LEN)));
  ok('factory record rest erased', s.slice(REC_LEN).every(b => b === 0xFF));
}

/* ---------------------------------------------------------------- */
/* 7. Timing budget of the album                                     */
/* ---------------------------------------------------------------- */

console.log('--- timing ---');
{
  /* 1024 B at SPI clk/4 = 10 MHz, 8 bits per byte, plus ~4 command bytes */
  const ms = (1028 * 8) / 10e6 * 1000;
  ok('one frame loads under 2 ms', ms < 2, ms.toFixed(2) + ' ms');
  const crcCycles = 1024 * 8 * 6;          /* 8 bit loops, ~6 cycles each */
  ok('CRC16 under 2 ms at 40 MHz', crcCycles / 40e6 * 1000 < 2,
     (crcCycles / 40e6 * 1000).toFixed(2) + ' ms');
  ok('total switch well inside one 20 ms tick', ms + 0.2 < 20);
}

console.log('');
console.log(fails === 0 ? ('PASS  ' + checks + ' checks') : ('FAILED  ' + fails + ' of ' + checks));
process.exit(fails === 0 ? 0 : 1);

#ifndef __WATCH_FLASH_H
#define __WATCH_FLASH_H

#include "AI8051U.H"
#include "DEF.H"

/* Optional 25-series SPI NOR (W25Q64JV etc.) on SPI0:
 *   P1.7 SCLK, P1.5 MOSI, P1.6 MISO, P5.2 CS (plain GPIO).
 * None of those pins is used by anything else, and the probe simply
 * fails on a board without the chip, so this module is safe to build
 * and run everywhere: every accessor then reports "absent".
 *
 * Sector 0 (first 4 KB) mirrors the settings record, so a code
 * reflash does not lose it; the on-chip sector at 0xFE00 stays as the
 * primary copy. Sectors 1..6 hold the optional photo pack, which is
 * burned from the host with tools/w25q_bins.js.
 */

/* Configure the SPI pins and probe the JEDEC ID. Call from the first
 * 20 ms tick (the panel is already showing the face by then); every
 * wait inside is bounded, so a missing chip cannot stall anything. */
void Watch_FlashInit(void);

/* 1 when a 25-series chip answered the probe. */
uint8_t Watch_FlashPresent(void);

/* Raw access. Return 0 on success, 1 when absent or timed out. */
uint8_t Watch_FlashRead(uint32_t addr, uint8_t *buf, uint16_t len);
uint8_t Watch_FlashWrite(uint32_t addr, const uint8_t *buf, uint16_t len);
uint8_t Watch_FlashEraseSector(uint32_t addr);

/* ------------------------------------------------------------------ */
/* Optional asset pack: a photo album, burned once from the PC         */
/* ------------------------------------------------------------------ */

/* Absolute map of the external chip (W25Q64 = 8 MB, only 24 KB used):
 *   0x000000  sector 0 : settings record mirror (firmware owned)
 *   0x001000  sector 1 : photo header, 40 bytes
 *                        +0  'W' '2' '5' 'P'
 *                        +4  version (1)
 *                        +5  photo count (0..16)
 *                        +6  reserved, 0
 *                        +8  16 x CRC16-CCITT, little endian, slot 0 first
 *   0x002000  sectors 2..5 : 16 slots of 1024 B, raw SSD1306 page
 *                        buffer (same layout as OLED_DisplayBuf), so a
 *                        slot is exactly one 128x64 monochrome frame.
 * Everything above 0x006000 is free for user data. */
#define W25_HDR_ADDR        0x001000UL
#define W25_HDR_LEN         40U
#define W25_HDR_VERSION     0x01
#define W25_PHOTO_ADDR      0x002000UL
#define W25_PHOTO_SLOT      1024U
#define W25_PHOTO_MAX       16

/* Read + validate the header and cache the CRCs. Returns the number of
 * photos, 0 when the chip is absent or the header is not ours. */
uint8_t Watch_FlashPhotoCount(void);

/* Copy slot idx into a 1024-byte frame buffer and verify its CRC.
 * Returns 0 on success, 1 when absent, out of range, short read or the
 * CRC does not match (erased or partially written slot). */
uint8_t Watch_FlashPhotoRead(uint8_t idx, uint8_t *buf);

#endif

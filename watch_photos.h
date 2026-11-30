#ifndef __WATCH_PHOTOS_H
#define __WATCH_PHOTOS_H

#include "AI8051U.H"
#include "DEF.H"

/* Photo album for the optional W25Q64.
 *
 * Each photo is one raw 128x64 monochrome frame in SSD1306 page order,
 * exactly the layout of OLED_DisplayBuf, so showing one is a single
 * 1024-byte SPI read plus a CRC check. The pack is produced on the PC
 * by tools/w25q_bins.js and burned into the chip once; the firmware
 * never writes it.
 *
 * Without the chip, or with an erased pack, the app says so and BACK
 * returns to the menu. Nothing else in the watch depends on this.
 */

/* Menu callback: read the pack header, show the first photo. */
void Watch_Photos_Open(void);

/* Every 20 ms. Returns 1 when the user asks to leave (BACK). */
uint8_t Watch_Photos_Tick(void);

/* Every frame: reloads the frame only when the photo changed, the
 * index hint expired or the screen was invalidated. */
void Watch_Photos_Render(void);

#endif

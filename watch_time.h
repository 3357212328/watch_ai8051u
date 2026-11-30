#ifndef __WATCH_TIME_H
#define __WATCH_TIME_H

#include "AI8051U.H"
#include "DEF.H"

/* On-chip RTC driver for AI8051U.
 * Registers live in XSFR space 0x7EFE60+, all values are plain HEX
 * (not BCD). The divider runs from the internal 32.768 kHz IRC, or from
 * an external 32.768 kHz crystal when one is fitted and starts (see
 * WatchTime_X32KProbe; no crystal is required). SubSec is the 1/128 s
 * counter, which gives free sub-second smoothness for colon blink and
 * progress bars. */

typedef struct WatchTime {
    uint8_t Year;     /* 0..99 = 20YY */
    uint8_t Month;    /* 1..12 */
    uint8_t Day;      /* 1..31 */
    uint8_t Hour;     /* 0..23 */
    uint8_t Minute;   /* 0..59 */
    uint8_t Second;   /* 0..59 */
    uint8_t SubSec;   /* 0..127, 1/128 s */
} WatchTime;

/* Start the internal 32K IRC, preload a sane default and run the RTC. */
void WatchTime_Init(void);

/* Read the current counters into t. Values are guaranteed valid unless
 * the user program wrote garbage via WatchTime_Set earlier. */
void WatchTime_Read(WatchTime *t);

/* Clamp, validate and write a new time. Triggers the SETRTC reload.
 * The RTC must already be running (WatchTime_Init called once). */
void WatchTime_Set(const WatchTime *t);

/* Discipline the RTC against the USB host frame counter (1 SOF per ms,
 * 11-bit FRAME1/FRAME2 in the SIE). The internal IRC32K drifts by about
 * -0.9%..+1.1% over -20..65 C, i.e. up to ~40 s per hour, which is the
 * bulk of any "clock is a minute off" report. While a host is attached
 * the drift is measured and removed one second at a time; with no SOF
 * packets (charger, unplugged) this is a no-op and the RC free-runs.
 * Call once per 20 ms UI tick. */
void WatchTime_Discipline(void);

/* Best-source selection, one step per 20 ms tick (WATCH_USE_X32K == 2,
 * the default): start the external 32.768 kHz crystal in the background
 * and switch the RTC to it when the hardware reports it stable; otherwise
 * keep IRC32K. No-op when the compile-time mode is 0 or 1. An external
 * DS3231/SD3078 still wins: watch_power.c re-anchors to it every minute. */
void WatchTime_X32KProbe(void);

/* Manual drift trim for standalone use (no USB host, no crystal): set
 * WATCH_TRIM_SPD in watch_time.c to the measured error in seconds per
 * day, positive when the clock runs fast. 0 turns it off. Compile-time
 * only: this build uses the whole 64K code space, so there is no EEPROM
 * sector left to persist a run-time value in. */
void WatchTime_TrimTick(void);

/* Number of days in month (1..12) of year 20xx (0..99), leap aware. */
uint8_t WatchTime_DaysInMonth(uint8_t year2, uint8_t month);

/* Weekday via Zeller's congruence, exact for 2000..2099.
 * year2  = 0..99 meaning 20YY, month 1..12, day 1..31.
 * Returns 0 = Sunday .. 6 = Saturday.
 * Public so usb_ctrl.c can sanity-check frames from the STC-ISP
 * "Set RTC" tool (frame carries a weekday byte). */
uint8_t WatchTime_Weekday(uint8_t year2, uint8_t month, uint8_t day);

#endif

/* Photo album app: shows the 128x64 frames stored in the external NOR.
 *
 * Input: UP / encoder CCW = previous, DOWN / ENTER / encoder CW = next,
 * BACK = leave. The index hint (n/m) is painted over the top-right
 * corner for one second after a switch, then the photo is reloaded so
 * the overlay leaves no trace.
 */

#include "watch_photos.h"
#include "oled.h"
#include "oled_ui.h"
#include "oled_ui_driver.h"
#include "usb_ctrl.h"
#include "watch_flash.h"

/* Hint lifetime in 20 ms ticks */
#define PHOTO_HINT_TICKS    50U

static uint8_t xdata PhotoCount;
static uint8_t xdata PhotoIdx;
static uint8_t xdata PhotoDirty;
static uint8_t xdata PhotoHint;
static uint8_t xdata PhotoLastEnter;
static uint8_t xdata PhotoLastBack;
static uint8_t xdata PhotoLastUp;
static uint8_t xdata PhotoLastDown;

static void Photo_Park(void)
{
    PhotoLastEnter = (uint8_t)(Key_GetEnterStatus() == 0);
    PhotoLastBack  = (uint8_t)(Key_GetBackStatus()  == 0);
    PhotoLastUp    = (uint8_t)(Key_GetUpStatus()    == 0);
    PhotoLastDown  = (uint8_t)(Key_GetDownStatus()  == 0);
}

/* Draw the "no pack" / "slot empty" pages. */
static void Photo_Message(uint8_t empty)
{
    OLED_Clear();
    if (PhotoCount == 0)
    {
        OLED_ShowString(20, 14, (char code *)"NO PHOTOS", OLED_8X16_HALF);
        OLED_ShowString(8, 38, (char code *)"BURN W25Q BIN", OLED_6X8_HALF);
    }
    else if (empty != 0)
    {
        OLED_ShowString(16, 14, (char code *)"SLOT EMPTY", OLED_8X16_HALF);
        OLED_ShowNum(56, 38, (uint32_t)(PhotoIdx + 1U), 2, OLED_6X8_HALF);
    }
}

/* Fill OLED_DisplayBuf with the current slot. */
static void Photo_Load(void)
{
    uint8_t *buf;

    /* Photos are authored white-on-black, so always render them in the
     * normal (non inverted) mode; the menu restores ColorMode on exit. */
    OLED_SetColorMode(1);

    if (PhotoCount == 0)
    {
        Photo_Message(0);
        return;
    }
    buf = (uint8_t *)&OLED_DisplayBuf[0][0];
    if (Watch_FlashPhotoRead(PhotoIdx, buf) != 0)
    {
        Photo_Message(1);
    }
}

/* Paint n/m in a cleared box over the top-right corner. */
static void Photo_DrawHint(void)
{
    OLED_ClearArea(80, 0, 48, 10);
    OLED_ShowNum(82, 1, (uint32_t)(PhotoIdx + 1U), 2, OLED_6X8_HALF);
    OLED_ShowChar(94, 1, '/', OLED_6X8_HALF);
    OLED_ShowNum(100, 1, (uint32_t)PhotoCount, 2, OLED_6X8_HALF);
}

void Watch_Photos_Open(void)
{
    Photo_Park();
    PhotoCount = Watch_FlashPhotoCount();
    PhotoIdx = 0;
    PhotoDirty = 1;
    PhotoHint = (uint8_t)((PhotoCount > 1U) ? PHOTO_HINT_TICKS : 0U);
}

uint8_t Watch_Photos_Tick(void)
{
    uint8_t pressEnter, pressBack, pressUp, pressDown, exitReq, step;
    short encU, encP;

    pressEnter = (uint8_t)(Key_GetEnterStatus() == 0);
    pressBack  = (uint8_t)(Key_GetBackStatus()  == 0);
    pressUp    = (uint8_t)(Key_GetUpStatus()    == 0);
    pressDown  = (uint8_t)(Key_GetDownStatus()  == 0);

    exitReq = 0;
    step = 0;
    if (USBCtrl_TakeBack() != 0)  { exitReq = 1; }
    if (USBCtrl_TakeEnter() != 0) { step = 1; }
    if (USBCtrl_TakeUp() != 0)    { step = 2; }
    if (USBCtrl_TakeDown() != 0)  { step = 1; }
    encU = USBCtrl_TakeEncoder();
    encP = Encoder_Get();
    if (encU > 0 || encP > 0)      { step = 1; }
    else if (encU < 0 || encP < 0) { step = 2; }

    if (pressEnter == 0 && PhotoLastEnter != 0) { step = 1; }
    if (pressUp == 0 && PhotoLastUp != 0)       { step = 2; }
    if (pressDown == 0 && PhotoLastDown != 0)   { step = 1; }
    if (pressBack == 0 && PhotoLastBack != 0)   { exitReq = 1; }

    PhotoLastEnter = pressEnter;
    PhotoLastBack  = pressBack;
    PhotoLastUp    = pressUp;
    PhotoLastDown  = pressDown;

    if (step != 0 && PhotoCount != 0)
    {
        if (step == 1)
        {
            PhotoIdx = (uint8_t)((PhotoIdx + 1U) % PhotoCount);
        }
        else
        {
            PhotoIdx = (uint8_t)((PhotoIdx == 0U) ? (PhotoCount - 1U)
                                                 : (PhotoIdx - 1U));
        }
        PhotoDirty = 1;
        PhotoHint = PHOTO_HINT_TICKS;
    }

    if (PhotoHint != 0)
    {
        PhotoHint--;
        if (PhotoHint == 0)
        {
            PhotoDirty = 1;     /* repaint to drop the overlay */
        }
    }

    if (exitReq != 0)
    {
        OLED_SetColorMode(ColorMode);
        return 1;
    }
    return 0;
}

void Watch_Photos_Render(void)
{
    if (PhotoDirty == 0 && PhotoHint == 0)
    {
        return;
    }
    Photo_Load();
    if (PhotoHint != 0)
    {
        Photo_DrawHint();
    }
    OLED_Update();
    PhotoDirty = 0;
}

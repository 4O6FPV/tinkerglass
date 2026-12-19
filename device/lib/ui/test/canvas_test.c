// SPDX-License-Identifier: AGPL-3.0-or-later
/* tg_ui_open_canvas on the host: prints what it found, one line, for canvas.test.ts. */
#include <stdio.h>
#include <string.h>

#include "tg_ui.h"

static size_t drawn(const uint32_t *px) {
    size_t n = 0;
    for (size_t i = 0; i < (size_t)TG_UI_W * TG_UI_H; i++) n += px[i] != 0;
    return n;
}

int main(void) {
    tg_ui *ui = tg_ui_open_canvas("canvas-test");
    if (!ui) { puts("open failed"); return 1; }
    size_t blank = drawn(tg_ui_pixels(ui));
    int w = tg_ui_text(ui, TG_FONT_MONO, 10, 10, "LINK 90 %", 0xffffffffu);
    tg_ui_rect(ui, 10, 100, 40, 20, 4, 0x80ff0000u);
    const uint32_t half = tg_ui_pixels(ui)[110 * TG_UI_W + 30];
    printf("blank=%zu text_w=%d drawn=%d half_alpha=%u present=%d key=%d\n", blank, w > 0, drawn(tg_ui_pixels(ui)) > 0,
           half >> 24, tg_ui_present(ui), tg_ui_key(ui, -1) == TG_UI_EXIT);
    tg_ui_close(ui);
    return 0;
}

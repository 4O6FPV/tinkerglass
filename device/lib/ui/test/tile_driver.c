// SPDX-License-Identifier: AGPL-3.0-or-later
/* What the pointer can aim at on a pane of catalog tiles below pinned_top rows: a hit per tile in
 * three columns, the pinned rows' controls on top of their rows, and no tile hit under the pins
 * when the grid is scrolled. Prints "ok" or the first failure. */
#include <stdio.h>

#include "ui_internal.h"

#define TILES 10
#define PINS 2

static int fail(const char *what, int a, int b) { printf("%s (%d, %d)\n", what, a, b); return 1; }

static const ui_hit *hit_of(const tg_ui *ui, int index, int part) {
    for (int i = ui->nhits - 1; i >= 0; i--)
        if (ui->hits[i].t.zone == TG_UI_ITEM && ui->hits[i].t.index == index && ui->hits[i].t.part == part) return &ui->hits[i];
    return NULL;
}

int main(void) {
    tg_ui *ui = tg_ui_open_canvas("tile-test");
    if (!ui) { puts("open failed"); return 1; }
    static tg_ui_item items[PINS + TILES];
    static char labels[TILES][12];
    items[0] = (tg_ui_item){ .label = "Refresh", .kind = TG_ITEM_ACTION };
    items[1] = (tg_ui_item){ .label = "Filter", .kind = TG_ITEM_CHOICE, .value = "All" };
    for (int i = 0; i < TILES; i++) {
        snprintf(labels[i], sizeof labels[i], "mod %d", i);
        items[PINS + i] = (tg_ui_item){ .label = labels[i], .kind = TG_ITEM_TILE, .value = "1.0", .detail = "a mod", .keys = "OK  install" };
    }
    const tg_ui_tab tab = { .label = "Mods" };
    tg_ui_screen s = { .tabs = &tab, .ntabs = 1, .focus = 1, .items = items, .n = PINS + TILES, .pinned_top = PINS };

    s.sel = PINS;
    tg_ui_pane(ui, &s);
    const ui_hit *t0 = hit_of(ui, PINS, TG_UI_WHOLE), *t1 = hit_of(ui, PINS + 1, TG_UI_WHOLE), *t2 = hit_of(ui, PINS + 2, TG_UI_WHOLE);
    const ui_hit *t3 = hit_of(ui, PINS + 3, TG_UI_WHOLE);
    if (!t0 || !t1 || !t2 || !t3) return fail("tiles of the first rows have no hit", !!t0, !!t3);
    if (t0->y != t1->y || t1->y != t2->y || t3->y <= t0->y) return fail("tiles are not three to a row", t0->y, t3->y);
    if (t0->x >= t1->x || t1->x >= t2->x) return fail("tiles are not left to right", t0->x, t2->x);
    tg_ui_target at = ui_hit_at(ui, t1->x + t1->w / 2, t1->y + t1->h / 2);
    if (at.zone != TG_UI_ITEM || at.index != PINS + 1) return fail("the middle of a tile aims at another item", at.zone, at.index);

    const ui_hit *pin = hit_of(ui, 0, TG_UI_WHOLE), *choice = hit_of(ui, 1, TG_UI_PREV);
    if (!pin || !hit_of(ui, 1, TG_UI_WHOLE) || !choice) return fail("a pinned row or its control has no hit", !!pin, !!choice);
    at = ui_hit_at(ui, choice->x + choice->w / 2, choice->y + choice->h / 2);
    if (at.zone != TG_UI_ITEM || at.index != 1 || at.part != TG_UI_PREV) return fail("the pinned row's control is not on top", at.index, at.part);
    int pins_end = hit_of(ui, 1, TG_UI_WHOLE)->y + hit_of(ui, 1, TG_UI_WHOLE)->h;

    s.sel = PINS + TILES - 1;
    tg_ui_pane(ui, &s);
    const ui_hit *last = hit_of(ui, s.sel, TG_UI_WHOLE);
    if (!last) return fail("the selected last tile is not on screen", s.sel, 0);
    if (!hit_of(ui, 0, TG_UI_WHOLE) || !hit_of(ui, 1, TG_UI_WHOLE)) return fail("the pinned rows left with the scroll", 0, 0);
    if (hit_of(ui, PINS, TG_UI_WHOLE)) return fail("the first tile did not scroll away", PINS, 0);
    for (int i = 0; i < ui->nhits; i++) {
        const ui_hit *h = &ui->hits[i];
        if (h->t.zone == TG_UI_ITEM && h->t.index >= PINS && h->y < pins_end) return fail("a tile is under the pinned rows", h->t.index, h->y);
    }

    s.sel = 0;
    tg_ui_pane(ui, &s);
    if (!hit_of(ui, PINS, TG_UI_WHOLE)) return fail("selecting a pinned row left the grid scrolled", s.sel, 0);

    /* a tile run split by the pin: the six tiles below it fit, so selecting the last must not scroll */
    tg_ui_screen run = { .tabs = &tab, .ntabs = 1, .focus = 1, .items = items + PINS, .n = 7, .pinned_top = 1, .sel = 6 };
    tg_ui_pane(ui, &run);
    for (int i = 1; i < 7; i++)
        if (!hit_of(ui, i, TG_UI_WHOLE)) return fail("a tile that fits scrolled away with the selection", i, 0);

    /* both ends pinned with an apply bar: the selected tile still shows, the pins give way */
    static tg_ui_item all[2 + 9 + TILES + 1];
    int n = 0;
    all[n++] = items[0];
    all[n++] = items[1];
    for (int i = 0; i < TILES; i++) all[n++] = items[PINS + i];
    for (int i = 0; i < 9; i++) all[n++] = (tg_ui_item){ .label = "reading", .value = "1", .kind = TG_ITEM_ROW };
    all[n++] = (tg_ui_item){ .label = "Apply", .kind = TG_ITEM_BAR };
    tg_ui_screen both = { .tabs = &tab, .ntabs = 1, .focus = 1, .items = all, .n = n, .pinned_top = 2, .pinned = 9, .sel = 2 };
    for (int sel = 2; sel < 2 + TILES; sel++) {
        both.sel = sel;
        tg_ui_pane(ui, &both);
        if (!hit_of(ui, sel, TG_UI_WHOLE)) return fail("the selected tile has no room between the pins", sel, 0);
    }

    puts("ok");
    tg_ui_close(ui);
    return 0;
}

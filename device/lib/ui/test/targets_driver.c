/* An app's own pointer targets, driven by $TG_UI_KEYS. SPDX-License-Identifier: AGPL-3.0-or-later */
#include <stdio.h>

#include "tg_ui.h"

int main(void) {
    tg_ui *ui = tg_ui_open("targets");
    if (!ui) return 1;
    tg_ui_pointer(ui, 1);
    tg_ui_target_add(ui, 100, 100, 100, 100, 7);
    tg_ui_target_add(ui, 150, 100, 100, 100, 8);
    for (;;) {
        const int k = tg_ui_key(ui, -1);
        if (k == TG_UI_EXIT) break;
        if (k == TG_UI_OK) {             /* the key that drops the targets */
            tg_ui_targets_clear(ui);
            continue;
        }
        const tg_ui_target t = tg_ui_hit(ui);
        printf("%s %d %d\n", k == TG_UI_CLICK ? "click" : "point", t.zone == TG_UI_CUSTOM, t.index);
    }
    tg_ui_close(ui);
    return 0;
}

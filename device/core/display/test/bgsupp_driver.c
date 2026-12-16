/* Host driver for bgsupp.h: a fake background layer with an opacity and a visibility.
 * stdin, one command per line:
 *   tick 0|1      one round of the UI's loop, suppression wanted or not
 *   view 0|1 0|1 the same for a view: wanted or not, there or taken out
 *   ui <n>        the UI sets the layer's opacity itself
 *   show          print "opacity=<n> visible=<v> sets=<count>"
 * SPDX-License-Identifier: AGPL-3.0-or-later */
#include <stdio.h>

#include "../bgsupp.h"

static struct { int opacity, visible, sets; } layer = { 255, 1, 0 };

static int get(void *l) { (void)l; return layer.opacity; }
static void set(void *l, int v) { (void)l; layer.opacity = v; layer.sets++; }

int main(void) {
    bg_supp s = { 0, 0 };
    bg_view w = { NULL, { 0, 0 } };
    char line[64];
    int v, there;
    while (fgets(line, sizeof line, stdin)) {
        if (sscanf(line, "tick %d", &v) == 1) bgsupp_tick(&s, v, &layer, get, set);
        else if (sscanf(line, "view %d %d", &v, &there) == 2) bgview_tick(&w, v, there ? &layer : NULL, get, set);
        else if (sscanf(line, "ui %d", &v) == 1) layer.opacity = v;
        else if (line[0] == 's') printf("opacity=%d visible=%d sets=%d\n", layer.opacity, layer.visible, layer.sets);
    }
    return 0;
}

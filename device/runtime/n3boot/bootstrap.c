/* N3 boot starter: /vendor/tg_bootstrap.so, preloaded from /vendor/tg_boot.rc into the stock
 * dji_services_exec binary /system/bin/dji_glasses (init's existing transition puts it in
 * u:r:dji_services:s0). Its constructor replaces this process with
 * /system/bin/sh /vendor/tg_boot.sh boot. Only the service started by our rc carries the
 * TG_TG_BOOT marker, so any other dji_glasses process preloaded with it runs normally.
 * SPDX-License-Identifier: AGPL-3.0-or-later */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

__attribute__((constructor)) static void tg_boot_bootstrap(void) {
    const char *boot = getenv("TG_TG_BOOT");
    if (!boot || !*boot) return;   /* normal dji_glasses: not ours */
    const char *script = getenv("TG_TG_SCRIPT");
    if (!script || !*script) _exit(127);
    /* drop the marker and LD_PRELOAD before exec: children must not inherit either */
    unsetenv("LD_PRELOAD");
    unsetenv("TG_TG_BOOT");
    unsetenv("TG_TG_SCRIPT");
    char *argv[] = { (char *)"/system/bin/sh", (char *)script, (char *)"boot", NULL };
    execv("/system/bin/sh", argv);
    dprintf(2, "tg_bootstrap: exec %s: %s\n", script, strerror(errno));
    _exit(127);
}

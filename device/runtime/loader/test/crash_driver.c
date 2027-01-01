/* Host driver for the loader's crash record: `null` follows a null pointer, `stack` is a hook that calls itself.
 * SPDX-License-Identifier: AGPL-3.0-or-later */
#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>

#include "../loader.c"

static volatile int g_sink;

__attribute__((noinline)) static int calls_itself(int n) {
    volatile char frame[256];
    frame[n & 255] = (char)n;
    return calls_itself(n + 1) + frame[0];
}

int main(int argc, char **argv) {
    if (argc != 2) return 2;
    static char own[65536];         /* glibc gives a thread none; bionic does */
    const stack_t alt = { .ss_sp = own, .ss_size = sizeof own };
    sigaltstack(&alt, NULL);
    tgc_join(g_crash_path, sizeof g_crash_path, TG_PATH_RUN, TG_FILE_CRASH);
    install_crash_handler();
    if (!strcmp(argv[1], "stack")) g_sink = calls_itself(0);
    else g_sink = *(volatile int *)0;
    return 0;
}

// SPDX-License-Identifier: AGPL-3.0-or-later
/* clock_client UTC_MS ZONE_MIN|keep: a mod that sets the clock through device/sdk/tg_clock.h.
 * $TG_TEST_NOCHLD: one that ignores SIGCHLD. */
#include "tg_clock.h"

int main(int argc, char **argv) {
    if (argc != 3) return 99;
    if (getenv("TG_TEST_NOCHLD")) signal(SIGCHLD, SIG_IGN);
    int rc = tg_clock_set(atoll(argv[1]), strcmp(argv[2], "keep") ? atoi(argv[2]) : TG_CLOCK_KEEP_ZONE);
    printf("%d %s\n", rc, tg_clock_strerror(rc));
    return rc;
}

/*
 * The flat layout (Goggles N3, contract/firmware.json install: vendor_flat): what the versioned
 * layout has in install.c. There is one set of files, /vendor/tg_* and TG_PATH_CURRENT; the hosts
 * replace it in place while no session runs, and without an index nothing starts.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#include <errno.h>
#include <fcntl.h>
#include <string.h>
#include <sys/file.h>
#include <unistd.h>

#include "tgd.h"

/* No RAM installs: nothing of ours may mount under enforcing. */
int tgd_is_ram(void) { return 0; }

int tgd_lock_vendor(int flags) {
    char p[TGC_PATH_MAX];
    P(p, TG_PATH_DATA_ROOT);
    int fd = open(p, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (fd < 0) return -1;
    while (flock(fd, flags) < 0)
        if (errno != EINTR) { close(fd); return -1; }
    return fd;
}

/* The mod of a library, by its name in /vendor (host/core/src/flat.ts, flatLibName). */
void flat_mod_of_path(const char *path, char *out, size_t n) {
    const char *s = strstr(path, TG_FLAT_PREFIX);
    size_t l = s ? strcspn(s + strlen(TG_FLAT_PREFIX), ". ") : 0;
    if (!l) { snprintf(out, n, "unknown"); return; }
    s += strlen(TG_FLAT_PREFIX);
    if (!strncmp(s, "core_", 5)) snprintf(out, n, "core.%.*s", (int)l - 5, s + 5);
    else snprintf(out, n, "%.*s", (int)l, s);
}

/*
 * tg_trace.h — timestamps of the console's way from a button to the screen, for `tg dev latency`
 * (contract files.ui_trace). The file is the switch: only the host creates it, and without it a
 * call is one failed open(), so nothing reaches flash without a host (docs/safety.md I7).
 *
 * One line per stage, "<CLOCK_MONOTONIC us> <stage> [args]"; host/core/src/latency.ts reads them.
 * Several processes append (O_APPEND, one write per line).
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#ifndef TG_TRACE_H
#define TG_TRACE_H

#include <errno.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include "tg_contract.h"

static inline int64_t tg_trace_us(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000000 + ts.tv_nsec / 1000;
}

/* errno is kept: callers sit inside hooks of DJI's functions */
__attribute__((format(printf, 2, 3)))
static inline void tg_trace(const char *path, const char *fmt, ...) {
    int64_t now = tg_trace_us();
    int e = errno;
    int fd = open(path, O_WRONLY | O_APPEND | O_CLOEXEC | O_NOFOLLOW);
    struct stat st;
    if (fd >= 0 && fstat(fd, &st) == 0 && S_ISREG(st.st_mode) && st.st_size < TG_LIMIT_UI_TRACE_BYTES) {
        char line[160];
        int n = snprintf(line, sizeof line, "%lld ", (long long)now);
        va_list ap;
        va_start(ap, fmt);
        int m = vsnprintf(line + n, sizeof line - (size_t)n - 1, fmt, ap);
        va_end(ap);
        if (m > 0 && m < (int)sizeof line - n - 1) {
            line[n + m] = '\n';
            (void)!write(fd, line, (size_t)(n + m + 1));
        }
    }
    if (fd >= 0) close(fd);
    errno = e;
}

#endif

/*
 * tg_clock.h — set the goggles' clock (header only).
 *
 *   int rc = tg_clock_set(utc_ms, 60);                    // UTC milliseconds, minutes east of UTC
 *   int rc = tg_clock_set(utc_ms, TG_CLOCK_KEEP_ZONE);    // a source without a zone, e.g. NTP
 *   if (rc != TG_CLOCK_OK) { ... tg_clock_strerror(rc) ... }
 *
 * The time is taken as right at the moment of the call: waiting and sending do not make it late.
 * The goggles keep whole hours of the zone, and the time and zone while they are off. The Goggles 3
 * lose the time, not the zone, if DJI's 2.4 GHz service (dji_gfsk_agent) doesn't run between the set
 * and the power-off; Analog stops it (docs/safety.md). The time jumps, so don't call it while
 * recording or flying.
 *
 * It runs core.hub's program, which sends the message, reads the clock back and exits; the hub
 * need not be running. It blocks for about a second, at worst 20: never call it on a UI thread.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#ifndef TG_CLOCK_H
#define TG_CLOCK_H

#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#include "tg_contract.h"

#ifdef __cplusplus
extern "C" {
#endif

#define TG_CLOCK_KEEP_ZONE INT32_MIN

/* Results, also the program's exit codes. */
#define TG_CLOCK_OK 0              /* set, and read back */
#define TG_CLOCK_BAD_TIME 2        /* outside the years or zones the goggles take */
#define TG_CLOCK_REFUSED 3         /* the goggles answered no */
#define TG_CLOCK_UNCONFIRMED 4     /* sent, but no answer or another time read back: may be set */
#define TG_CLOCK_NOT_SENT 5        /* the program or DJI's tool could not be run */
#define TG_CLOCK_BUSY 6            /* others were setting it, or had the bus address: nothing was sent */

static inline const char *tg_clock_strerror(int rc) {
    switch (rc) {
    case TG_CLOCK_OK: return "set";
    case TG_CLOCK_BAD_TIME: return "not a time the goggles take";
    case TG_CLOCK_REFUSED: return "the goggles refused the time";
    case TG_CLOCK_UNCONFIRMED: return "no confirmation; the time may be set";
    case TG_CLOCK_NOT_SENT: return "could not be sent";
    case TG_CLOCK_BUSY: return "the goggles are busy; nothing was sent";
    default: return "unknown result";
    }
}

/* Runs the program and reports its result through `out`. The caller can't wait for that itself: one that
 * ignores SIGCHLD, or reaps every child, never sees an exit code. */
static inline void tg_clock_child_(const char *path, char **argv, char **env, int out) {
    int nul = open("/dev/null", O_RDWR);
    out = fcntl(out, F_DUPFD_CLOEXEC, 3);
    if (nul >= 0) { dup2(nul, 0); dup2(nul, 1); dup2(nul, 2); }
    signal(SIGCHLD, SIG_DFL);
    pid_t pid = fork();
    if (pid == 0) {
        execve(path, argv, env);
        _exit(TG_CLOCK_NOT_SENT);
    }
    int st = 0;
    pid_t r;
    do r = waitpid(pid, &st, 0); while (r < 0 && errno == EINTR);
    unsigned char rc = TG_CLOCK_UNCONFIRMED;
    if (pid < 0) rc = TG_CLOCK_NOT_SENT;
    else if (r == pid && WIFEXITED(st)) rc = (unsigned char)WEXITSTATUS(st);
    while (write(out, &rc, 1) < 0 && errno == EINTR) {}
    _exit(0);
}

/* As tg_clock_set, with utc_ms right at at_ms on CLOCK_BOOTTIME (milliseconds), not at the call:
 * for a time that came from elsewhere a while ago (tgd clock, for a host's request). */
static inline int tg_clock_set_at(int64_t utc_ms, int zone_min, int64_t at_ms) {
    extern char **environ;
    char utc[24], zone[16], at[24];
    const char *path = TG_PATH_HUB_PROGRAM;
#ifdef TG_HOST
    if (getenv("TG_TEST_HUB")) path = getenv("TG_TEST_HUB");
#endif
    snprintf(at, sizeof at, "%lld", (long long)at_ms);
    snprintf(utc, sizeof utc, "%lld", (long long)utc_ms);
    if (zone_min == TG_CLOCK_KEEP_ZONE) snprintf(zone, sizeof zone, "keep");
    else snprintf(zone, sizeof zone, "%d", zone_min);
    char *argv[] = { (char *)"tinkerglass_hub", (char *)"--set-clock", utc, zone, at, NULL };
    /* a caller inside dji_glasses: the program must not load the mods. Built before the fork,
     * after which a threaded process may not allocate. */
    size_t n = 0, k = 0;
    while (environ && environ[n]) n++;
    char **env = (char **)calloc(n + 1, sizeof *env);
    if (!env) return TG_CLOCK_NOT_SENT;
    for (size_t i = 0; i < n; i++)
        if (strncmp(environ[i], "LD_PRELOAD=", 11)) env[k++] = environ[i];
    int fd[2];
    if (pipe(fd) < 0) { free(env); return TG_CLOCK_NOT_SENT; }
    for (int i = 0; i < 2; i++) fcntl(fd[i], F_SETFD, FD_CLOEXEC);
    pid_t pid = fork();
    if (pid == 0) tg_clock_child_(path, argv, env, fd[1]);
    free(env);
    close(fd[1]);
    unsigned char rc = TG_CLOCK_UNCONFIRMED;
    ssize_t n_read;
    do n_read = pid < 0 ? 0 : read(fd[0], &rc, 1); while (n_read < 0 && errno == EINTR);
    close(fd[0]);
    if (pid < 0) return TG_CLOCK_NOT_SENT;
    while (waitpid(pid, NULL, 0) < 0 && errno == EINTR) {}
    return rc;
}

static inline int tg_clock_set(int64_t utc_ms, int zone_min) {
    struct timespec ts;
    clock_gettime(CLOCK_BOOTTIME, &ts);
    return tg_clock_set_at(utc_ms, zone_min, (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000);
}

#ifdef __cplusplus
}
#endif
#endif /* TG_CLOCK_H */

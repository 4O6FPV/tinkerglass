/*
 * tg_mdns.h — announcing a service on the network: DNS-SD (RFC 6763) through core.network's mDNS responder. A mod
 * registers each service as a file in the network mod's run dir (contract network.mdns_dir); the responder reads the
 * folder every second and announces what is there, on every interface it answers on, under the goggles' own name,
 * and withdraws a service when its file goes or its writer ends. The mod never opens port 5353.
 *
 * The file is "<mod>.<name>", written whole and renamed into place, and starts with the writer's pid= and start=
 * lines (tg_status_self): it counts only while that process lives, so a mod that crashes leaves nothing announced.
 *
 *   type=_airplay._tcp       _<1 to 15 of a-z 0-9 '-'>._tcp or _udp
 *   instance=<text>          1 to 63 printable ASCII bytes without '.' ('@' and spaces are fine)
 *   port=<1..65535>
 *   txt=<key=value>          one line for each TXT entry, at most 255 bytes each and 1300 in all
 *
 * The responder runs while the user has the mDNS switch on, or while a process holds it: tg_mdns_ensure() leaves
 * this process's holder file (".hold-<pid>" in the same folder, only pid= and start=) and starts the responder when it is
 * off, tg_mdns_release() takes the file away. One that only holders keep up ends with the last of them, also when they
 * crash; a user's switch on keeps it, a user's switch off ends it. Needs SDK 1.10.0 and core.network 1.0.0 (requires "core.network": "^1.0.0").
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#ifndef TG_MDNS_H
#define TG_MDNS_H

#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include "tg_contract.h"
#include "tg_request.h"
#include "tg_status.h"

#define TG_MDNS_FILE_MAX 4096
#define TG_MDNS_TXT_MAX 1300

static inline const char *tg_mdns_root(void) {
    const char *r = getenv("TG_RUN_ROOT");
    return r && *r ? r : TG_PATH_RUN;
}

/* <run root>/network/<mdns dir> (and the file in it); 0, or -1 when it does not fit */
static inline int tg_mdns_path(const char *file, char *out, size_t n) {
    int k = file ? snprintf(out, n, "%s/%s/%s/%s", tg_mdns_root(), TG_NETWORK_MOD, TG_NETWORK_MDNS_DIR, file)
                 : snprintf(out, n, "%s/%s/%s", tg_mdns_root(), TG_NETWORK_MOD, TG_NETWORK_MDNS_DIR);
    return k > 0 && (size_t)k < n ? 0 : -1;
}

/* Registers (or replaces) one service. file: "<your mod id>.<name>" (letters, digits, '.', '_', '-'). txt: the
 * entries "key=value", ntxt of them. The responder checks everything again and logs what it refuses; this checks
 * the size and the characters, so that a mistake is found here. 0, or -1 with errno (ENOENT: core.network is not
 * installed; tgd makes the folder where it is). */
static inline int tg_mdns_publish(const char *file, const char *type, const char *instance, unsigned port, const char *const *txt, int ntxt) {
    char path[512], text[TG_MDNS_FILE_MAX];
    if (!file || !*file || *file == '.' || strlen(file) > 64 || !type || !instance || !*instance || strchr(instance, '.') || port < 1 || port > 65535) {
        errno = EINVAL;
        return -1;
    }
    for (const char *c = file; *c; c++)
        if (!((*c >= 'a' && *c <= 'z') || (*c >= 'A' && *c <= 'Z') || (*c >= '0' && *c <= '9') || *c == '.' || *c == '_' || *c == '-')) { errno = EINVAL; return -1; }
    if (tg_mdns_path(file, path, sizeof path) < 0) { errno = ENAMETOOLONG; return -1; }
    int k = tg_status_self(text, sizeof text);
    k += snprintf(text + k, sizeof text - (size_t)k, "type=%s\ninstance=%s\nport=%u\n", type, instance, port);
    size_t total = 0;
    for (int i = 0; i < ntxt; i++) {
        size_t l = strlen(txt[i]);
        total += 1 + l;
        if (l > 255 || total > TG_MDNS_TXT_MAX || strchr(txt[i], '\n') || (size_t)k + l + 8 >= sizeof text) { errno = EMSGSIZE; return -1; }
        k += snprintf(text + k, sizeof text - (size_t)k, "txt=%s\n", txt[i]);
    }
    if (strlen(text) != (size_t)k) { errno = EINVAL; return -1; }
    return tg_status_store(path, text);
}

/* The same for a TXT record as DNS carries it: strings each led by a length byte (what the AirPlay code builds). */
static inline int tg_mdns_publish_dns_txt(const char *file, const char *type, const char *instance, unsigned port, const unsigned char *txt, size_t len) {
    const char *entry[64];
    char text[TG_MDNS_TXT_MAX + 64];
    size_t o = 0;
    int n = 0;
    for (size_t i = 0; i < len;) {
        size_t l = txt[i++];
        if (!l) continue;
        if (l > len - i || n >= 64 || o + l + 1 > sizeof text) { errno = EMSGSIZE; return -1; }
        entry[n++] = text + o;
        memcpy(text + o, txt + i, l);
        text[o + l] = 0;
        o += l + 1;
        i += l;
    }
    return tg_mdns_publish(file, type, instance, port, entry, n);
}

static inline void tg_mdns_withdraw(const char *file) {
    char path[512];
    if (tg_mdns_path(file, path, sizeof path) == 0) unlink(path);
}

/* 1 while the mDNS responder runs (its state file names a live process) */
static inline int tg_mdns_running(void) {
    char path[512];
    struct stat last;
    tg_status s;
    memset(&last, 0, sizeof last);
    memset(&s, 0, sizeof s);
    snprintf(path, sizeof path, "%s/%s/%s", tg_mdns_root(), TG_NETWORK_MOD, TG_NETWORK_MDNS_STATE);
    return tg_status_load(path, &last, &s) >= 0 && s.pid > 1 && tg_status_writer_alive(&s);
}

static inline int tg_mdns_launch(const char *arg) {
    char prefix[512], line[128], req[TG_REQUEST_PATH];
    snprintf(prefix, sizeof prefix, "%s/%s", tg_mdns_root(), TG_FILE_LAUNCH);
    int n = snprintf(line, sizeof line, "%s %s\n", TG_NETWORK_MDNS_ENTRY, arg);
    return tg_request_put(prefix, "mdns", line, (size_t)n, req, sizeof req);
}

static inline int tg_mdns_hold_path(char *out, size_t n) {
    char name[32];
    snprintf(name, sizeof name, ".hold-%ld", (long)getpid());
    return tg_mdns_path(name, out, n);
}

/* Lets go of the responder (what tg_mdns_ensure took). */
static inline void tg_mdns_release(void) {
    char path[512];
    if (tg_mdns_hold_path(path, sizeof path) == 0) unlink(path);
}

/* Holds the responder for this process and makes sure it runs: 0, or -1 when it does not run after timeout_ms (then
 * nothing is held). One hold for a process, however often this is called. Not on a UI thread: it waits. */
static inline int tg_mdns_ensure(int timeout_ms) {
    char path[512], self[64];
    tg_status_self(self, sizeof self);
    if (tg_mdns_hold_path(path, sizeof path) < 0 || tg_status_store(path, self) < 0) return -1;
    if (tg_mdns_running()) return 0;    /* after the hold: a responder about to end looks for one once more */
    int asked = tg_mdns_launch("hold");
    for (int waited = 0; asked == 0 && waited < timeout_ms; waited += 50) {
        if (tg_mdns_running()) return 0;
        usleep(50000);
    }
    if (asked == 0 && tg_mdns_running()) return 0;
    tg_mdns_release();
    return -1;
}

#endif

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
 * The responder runs only while the network mod's mDNS switch is on: tg_mdns_ensure() turns it on (a launch request
 * for core.menu) when it is off, tg_mdns_release() turns it off again if this process had to and no other service
 * is registered. Needs SDK 1.10.0 and core.network 1.0.0 (requires "core.network": "^1.0.0").
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */
#ifndef TG_MDNS_H
#define TG_MDNS_H

#include <dirent.h>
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
 * the size and the characters, so that a mistake is found here. 0, or -1 with errno. */
static inline int tg_mdns_publish(const char *file, const char *type, const char *instance, unsigned port, const char *const *txt, int ntxt) {
    char path[512], text[TG_MDNS_FILE_MAX];
    if (!file || !*file || *file == '.' || strlen(file) > 64 || !type || !instance || !*instance || strchr(instance, '.') || port < 1 || port > 65535) {
        errno = EINVAL;
        return -1;
    }
    for (const char *c = file; *c; c++)
        if (!((*c >= 'a' && *c <= 'z') || (*c >= 'A' && *c <= 'Z') || (*c >= '0' && *c <= '9') || *c == '.' || *c == '_' || *c == '-')) { errno = EINVAL; return -1; }
    if (tg_mdns_path(file, path, sizeof path) < 0) { errno = ENAMETOOLONG; return -1; }
    /* the network mod's run dir and the folder may not be there yet */
    char dir[512];
    if (tg_mdns_path(NULL, dir, sizeof dir) == 0) {
        char up[512];
        snprintf(up, sizeof up, "%s", dir);
        char *slash = strrchr(up, '/');
        if (slash) { *slash = 0; mkdir(up, 0771); }
        mkdir(dir, 0771);
    }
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

/* Makes sure the responder runs: 0 when it did already, 1 when this call started it (give that to tg_mdns_release),
 * -1 when it is not running after timeout_ms. Not on a UI thread: it waits. */
static inline int tg_mdns_ensure(int timeout_ms) {
    if (tg_mdns_running()) return 0;
    if (tg_mdns_launch("up") < 0) return -1;
    for (int waited = 0; waited < timeout_ms; waited += 50) {
        if (tg_mdns_running()) return 1;
        usleep(50000);
    }
    return tg_mdns_running() ? 1 : -1;
}

/* Stops the responder when started is 1 (what tg_mdns_ensure returned) and no live service is registered: withdraw
 * your own first. */
static inline void tg_mdns_release(int started) {
    if (started != 1) return;
    char dir[512];
    if (tg_mdns_path(NULL, dir, sizeof dir) == 0) {
        DIR *d = opendir(dir);
        if (d) {
            for (struct dirent *e; (e = readdir(d));) {
                if (e->d_name[0] == '.') continue;
                char path[640], text[TG_MDNS_FILE_MAX];
                snprintf(path, sizeof path, "%s/%s", dir, e->d_name);
                tg_status s;
                memset(&s, 0, sizeof s);
                if (tg_status_read(path, text, sizeof text) == 0) {
                    tg_status_parse(text, &s);
                    if (s.pid > 1 && tg_status_writer_alive(&s)) { closedir(d); return; }
                }
            }
            closedir(d);
        }
    }
    tg_mdns_launch("down");
}

#endif
